// Guided front-desk flows (#71): what a check-in or check-out needs, and one atomic call that does it all.
// Check-in: ID details, deposit and room are recorded together or not at all. Check-out: blockers and warnings are listed,
// and the balance can be settled in the same call. The plain checkIn / checkOut functions in stays.js are unchanged.
import { AppError, audit, businessDate, getSetting, need, nightsBetween, tx } from "./db.js";
import { checkIn, checkOut, getReservation } from "./stays.js";
import { folioBalance, postPayment } from "./billing.js";
import { feeNow, policyText } from "./policy.js";
import { updateGuest } from "./guests.js";
import { getSignature, mask, decryptField, isEncrypted } from "./pii.js";
import { earlyFee, lateFee, settleFee } from "./upsell.js";
import { postCharge } from "./billing.js";

const ID_FIELDS = [["id_type", "ID type"], ["id_number", "ID number"], ["passport_no", "Passport no."], ["nationality", "Nationality"], ["date_of_birth", "Date of birth"],
  ["address", "Address"], ["visa_no", "Visa no."], ["purpose_of_visit", "Purpose of visit"]];
const WIZARD_GUEST_KEYS = new Set([...ID_FIELDS.map(([k]) => k), "signature", "phone", "email"]);

function load(db, id) {
  const r = db.prepare("SELECT r.*, g.name guest_name FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.id = ?").get(id);
  need(r, "Reservation not found", 404, "not_found");
  return r;
}
const paidOn = (db, id) => db.prepare("SELECT COALESCE(SUM(l.amount), 0) s FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.reservation_id = ? AND l.kind = 'payment'").get(id).s;

export function checkInPrep(db, user, id, now = new Date()) {
  const r = load(db, id);
  need(r.status === "reserved", `Reservation is ${r.status}, cannot check in`, 409, "conflict");
  const today = businessDate(db);
  const g = db.prepare("SELECT * FROM guests WHERE id = ?").get(r.guest_id);
  const shown = (k) => { const v = isEncrypted(g[k]) ? decryptField(db, k, g[k]) : g[k]; return ["id_number", "passport_no", "date_of_birth", "visa_no"].includes(k) ? mask(v, k) : v ?? ""; };
  const rooms = db.prepare("SELECT id, number, floor, hk_status, ooo_from, ooo_to FROM rooms WHERE active = 1 AND room_type_id = ? ORDER BY floor, number").all(r.room_type_id).map((m) => {
    const ooo = !!(m.ooo_from && m.ooo_from <= today && (!m.ooo_to || today < m.ooo_to));
    const busy = db.prepare("SELECT code FROM reservations WHERE room_id = ? AND status = 'checked_in'").get(m.id);
    const reason = ooo ? "out of order" : busy ? `occupied by ${busy.code}` : m.hk_status === "dirty" ? "not cleaned yet" : "";
    return { id: m.id, number: m.number, floor: m.floor, ready: !reason, reason, assigned: m.id === r.room_id };
  });
  const ready = rooms.filter((m) => m.ready);
  const suggested = ready.find((m) => m.assigned) ?? ready[0] ?? null;
  const f = feeNow(db, r), paid = paidOn(db, id);
  return {
    reservation: { id: r.id, code: r.code, guest: r.guest_name, check_in: r.check_in, check_out: r.check_out, nights: nightsBetween(r.check_in, r.check_out), adults: r.adults, children: r.children, notes: r.notes },
    arrives_today: r.check_in === today, early: r.check_in > today, held_online: !!r.hold_expires_at,
    guest: { id: g.id, name: g.name, vip: !!g.vip, blacklisted: !!g.blacklisted, has_signature: !!getSignature(db, g.id) },
    id: { present: !!(g.id_number || g.passport_no), required: getSetting(db, "require_id_at_checkin") === "1", fields: ID_FIELDS.map(([name, label]) => ({ name, label, value: shown(name) })) },
    rooms, suggested_room_id: suggested?.id ?? null,
    deposit: { required: f.deposit_required, paid, due: Math.max(0, f.deposit_required - paid) }, policy: policyText(f.policy), early_fee: earlyFee(db, r, now),
  };
}

export function checkInFull(db, user, id, { room_id, guest, deposit, early_fee } = {}, { now = new Date() } = {}) {
  return tx(db, () => {
    const r = load(db, id);
    if (guest && typeof guest === "object") {
      const clean = Object.fromEntries(Object.entries(guest).filter(([k, v]) => WIZARD_GUEST_KEYS.has(k) && typeof v === "string"));
      if (Object.keys(clean).length) updateGuest(db, user, r.guest_id, clean);
    }
    if (getSetting(db, "require_id_at_checkin") === "1") {
      const g = db.prepare("SELECT id_number, passport_no FROM guests WHERE id = ?").get(r.guest_id);
      if (!g.id_number && !g.passport_no) throw new AppError("Record the guest's ID number or passport before check-in", 409, "id_required");
    }
    let dep = null;
    if (deposit && deposit.amount !== undefined && deposit.amount !== null && deposit.amount !== "") {
      const f = db.prepare("SELECT id FROM folios WHERE reservation_id = ? AND status = 'open' ORDER BY id LIMIT 1").get(id);
      need(f, "No open folio to take the deposit on", 409, "conflict");
      postPayment(db, user, { folio_id: f.id, method: deposit.method, amount: deposit.amount, ref: "deposit at check-in" });
      dep = { method: deposit.method, amount: deposit.amount };
    }
    const fee = earlyFee(db, r, now);
    if (fee.amount) { const f = db.prepare("SELECT id FROM folios WHERE reservation_id = ? AND status = 'open' ORDER BY id LIMIT 1").get(id); need(f, "No open folio", 409, "conflict"); settleFee(db, user, { reservation: r, folioId: f.id, fee, decision: early_fee, dept: "early_checkin", label: "early check-in", postCharge }); }
    const res = checkIn(db, user, id, room_id);
    audit(db, user?.id, "reservation.check_in_wizard", "reservation", id, { room: res.room_number, deposit: dep, id_recorded: !!guest });
    return { ...res, registration_url: `/api/documents/registration/${id}` };
  });
}

export function checkOutPrep(db, id, now = new Date()) {
  const r = load(db, id);
  need(r.status === "checked_in", `Reservation is ${r.status}, cannot check out`, 409, "conflict");
  const res = getReservation(db, id), today = businessDate(db);
  const open = res.folios.filter((f) => f.status === "open");
  const balance = open.reduce((a, f) => a + f.balance, 0);
  const list = [];
  if (balance > 0) list.push({ key: "balance_due", level: "bad", blocking: true, amount: balance, text: "The guest has an unpaid balance. Take payment, or reverse a charge that is wrong." });
  if (balance < 0) list.push({ key: "refund_due", level: "bad", blocking: true, amount: -balance, text: "The guest has paid more than the bill. Refund the difference first." });
  if (r.check_out > today) list.push({ key: "early_departure", level: "warn", blocking: false, text: `Leaving ${nightsBetween(today, r.check_out)} night${nightsBetween(today, r.check_out) === 1 ? "" : "s"} before the booked date. The unused nights stay on the bill unless you change the dates first.` });
  if (r.check_out < today) list.push({ key: "late_departure", level: "warn", blocking: false, text: `Checking out ${nightsBetween(r.check_out, today)} night${nightsBetween(r.check_out, today) === 1 ? "" : "s"} after the booked date. Late nights are charged by the night audit.` });
  const late = lateFee(db, r, now);
  if (late.amount) list.push({ key: "late_fee", level: "warn", blocking: false, amount: late.amount, text: `Left after ${late.standard_time}: a late check-out fee applies (charge it or waive it with a reason).` });
  list.push({ key: "room_dirty", level: "info", blocking: false, text: `Room ${res.room_number} will be marked dirty for housekeeping.` });
  return { reservation: { id: r.id, code: r.code, guest: r.guest_name, room: res.room_number, check_in: r.check_in, check_out: r.check_out }, balance, folios: res.folios, checklist: list, late_fee: late, can_check_out: !list.some((c) => c.blocking) };
}

export function checkOutFull(db, user, id, { payment, late_fee } = {}, { now = new Date() } = {}) {
  return tx(db, () => {
    const r = load(db, id);
    const fee = lateFee(db, r, now);
    if (fee.amount) { const f = db.prepare("SELECT id FROM folios WHERE reservation_id = ? AND status = 'open' ORDER BY id LIMIT 1").get(id); need(f, "No open folio", 409, "conflict"); settleFee(db, user, { reservation: r, folioId: f.id, fee, decision: late_fee, dept: "late_checkout", label: "late check-out", postCharge }); }
    if (payment && typeof payment === "object") {
      need(typeof payment.method === "string" && payment.method.trim(), "method is required to take payment");
      for (const f of db.prepare("SELECT id FROM folios WHERE reservation_id = ? AND status = 'open'").all(id)) {
        const b = folioBalance(db, f.id);
        if (b > 0) postPayment(db, user, { folio_id: f.id, method: payment.method.trim(), amount: b, ref: "settled at check-out" });
      }
    }
    checkOut(db, user, id);
    audit(db, user?.id, "reservation.check_out_wizard", "reservation", id, { paid_now: !!payment });
    return getReservation(db, id);
  });
}
