// Rooms, availability and reservations. Availability is checked and the booking written inside one
// BEGIN IMMEDIATE transaction, so two front-desk users (or two API calls) can never both take the last room.
import { feeNow, policyText, termsFor } from "./policy.js";
import { AppError, addDays, audit, businessDate, eachNight, int, isDate, need, nextCounter, nightsBetween, tx } from "./db.js";
import { randomBytes } from "node:crypto";
import { cleanTags } from "./tags.js";
import { roomClash } from "./roomplan.js";
import { copyPlanPackages } from "./packages.js";
import { closeFolioIfSettled, createFolio, folioBalance, postCharge } from "./billing.js";
import { applyPromo, checkRestrictions, quote } from "./pricing.js";

/**
 * Rooms left per night for a room type. `holds` (default on) also subtracts the unpicked rooms of live group blocks (cut-off not yet passed);
 * `groupId` leaves that group's own block out, so its members can use the rooms held for them. Invariant checks pass holds: false.
 */
export function roomTypeAvailability(db, roomTypeId, from, to, ignoreReservationId = 0, { holds = true, groupId = 0 } = {}) {
  const total = db.prepare("SELECT COUNT(*) c FROM rooms WHERE room_type_id = ? AND active = 1").get(roomTypeId).c;
  const rooms = db.prepare("SELECT ooo_from, ooo_to FROM rooms WHERE room_type_id = ? AND active = 1 AND ooo_from IS NOT NULL").all(roomTypeId);
  const res = db.prepare(
    `SELECT check_in, check_out FROM reservations WHERE room_type_id = ? AND status IN ('reserved','checked_in')
     AND (hold_expires_at IS NULL OR hold_expires_at > ?) AND check_in < ? AND check_out > ? AND id != ?`).all(roomTypeId, new Date().toISOString(), to, from, ignoreReservationId);
  const ext = db.prepare("SELECT start_date, end_date FROM external_blocks WHERE room_type_id = ? AND start_date < ? AND end_date > ?").all(roomTypeId, to, from);
  const today = businessDate(db);
  const blocks = holds ? db.prepare(
    `SELECT g.id gid, g.arrival, g.departure, b.rooms FROM room_groups g JOIN room_group_blocks b ON b.group_id = g.id
     WHERE b.room_type_id = ? AND g.status IN ('tentative','definite') AND (g.cutoff_date IS NULL OR ? <= g.cutoff_date) AND g.arrival < ? AND g.departure > ? AND g.id != ?`).all(roomTypeId, today, to, from, groupId) : [];
  const picked = blocks.length ? db.prepare(
    `SELECT group_id gid, check_in, check_out FROM reservations WHERE room_type_id = ? AND status IN ('reserved','checked_in') AND group_id IN (${blocks.map((b) => b.gid).join(",")})
     AND (hold_expires_at IS NULL OR hold_expires_at > ?) AND check_in < ? AND check_out > ?`).all(roomTypeId, new Date().toISOString(), to, from) : [];
  const perNight = [];
  for (const d of eachNight(from, to)) {
    const ooo = rooms.filter((r) => r.ooo_from <= d && (!r.ooo_to || d < r.ooo_to)).length;
    const booked = res.filter((r) => r.check_in <= d && d < r.check_out).length + ext.filter((r) => r.start_date <= d && d < r.end_date).length;
    const held = blocks.filter((b) => b.arrival <= d && d < b.departure).reduce((a, b) => a + Math.max(0, b.rooms - picked.filter((p) => p.gid === b.gid && p.check_in <= d && d < p.check_out).length), 0);
    perNight.push({ date: d, total, out_of_order: ooo, booked, held, available: Math.max(0, total - ooo - booked - held), margin: total - ooo - booked - held });
  }
  return { room_type_id: roomTypeId, min_available: Math.min(...perNight.map((n) => n.available)), nights: perNight };
}

export function availability(db, from, to) {
  need(isDate(from) && isDate(to) && to > from, "from/to must be dates with to after from");
  return db.prepare("SELECT * FROM room_types ORDER BY base_rate").all().map((t) => ({
    ...t, ...roomTypeAvailability(db, t.id, from, to), nights: undefined, night_count: nightsBetween(from, to),
  }));
}

export function setOutOfOrder(db, user, roomId, { from, to = null, reason = "" }) {
  return tx(db, () => {
    const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId);
    need(room, "Room not found", 404, "not_found");
    if (from === null || from === undefined) {
      db.prepare("UPDATE rooms SET ooo_from = NULL, ooo_to = NULL, ooo_reason = NULL WHERE id = ?").run(roomId);
    } else {
      need(isDate(from) && (to === null || (isDate(to) && to > from)), "Invalid out-of-order dates");
      const inHouse = db.prepare("SELECT 1 FROM reservations WHERE room_id = ? AND status = 'checked_in'").get(roomId);
      need(!inHouse, "Room is occupied; check the guest out or move them first", 409, "conflict");
      db.prepare("UPDATE rooms SET ooo_from = ?, ooo_to = ?, ooo_reason = ? WHERE id = ?").run(from, to, reason, roomId);
      // Taking a room out of service must not leave more bookings than usable rooms on any night (rolled back if it does).
      const start = from > businessDate(db) ? from : businessDate(db);
      const end = to ?? addDays(start, 366);
      if (end > start) {
        const worst = roomTypeAvailability(db, room.room_type_id, start, end, 0, { holds: false }).nights.find((n) => n.margin < 0);
        if (worst) throw new AppError(`Cannot take room ${room.number} out of order: ${worst.booked} bookings but only ${worst.total - worst.out_of_order} usable rooms on ${worst.date}. Move or cancel a booking first.`, 409, "oversell");
      }
    }
    audit(db, user?.id, "room.out_of_order", "room", roomId, { from, to, reason });
  });
}

export function createReservation(db, user, input) {
  return tx(db, () => {
    const { check_in, check_out } = input;
    need(isDate(check_in) && isDate(check_out) && check_out > check_in, "Check-out must be after check-in");
    need(check_in >= businessDate(db), `Check-in cannot be before the current business date (${businessDate(db)})`);
    const type = db.prepare("SELECT * FROM room_types WHERE id = ?").get(input.room_type_id);
    need(type, "Room type not found", 404, "not_found");
    const adults = int(input.adults ?? 1, "adults", { min: 1 });
    const children = int(input.children ?? 0, "children");
    need(adults <= type.max_adults && children <= type.max_children, `${type.name} sleeps at most ${type.max_adults} adults and ${type.max_children} children`);
    const planId = input.rate_plan_id ?? null;
    if (!input.override_restrictions) checkRestrictions(db, type.id, planId, check_in, check_out);
    const override = input.rate_per_night == null ? null : int(input.rate_per_night, "rate_per_night");
    const quoted = quote(db, type.id, planId, check_in, check_out, { adults, children, account_id: input.account_id ?? null });
    let nights = quoted.map((n) => ({ date: n.date, rate: override ?? n.rate }));
    let promoCode = null;
    if (input.promo_code) { need(override === null, "A promo code cannot be combined with a fixed rate"); need(!quoted.some((n) => n.contract), "A promo code cannot be combined with the company's negotiated rate"); const ap = applyPromo(db, input.promo_code, type.id, check_in, check_out, nights); nights = ap.nights; promoCode = ap.promo.code; }
    const rate = Math.round(nights.reduce((a, n) => a + n.rate, 0) / nights.length);

    const avail = roomTypeAvailability(db, type.id, check_in, check_out, 0, { groupId: input.group_id ?? 0 });
    if (avail.min_available < 1) {
      const full = avail.nights.find((n) => n.available < 1).date;
      throw new AppError(`No ${type.name} rooms available on ${full}`, 409, "no_availability");
    }

    let guestId = input.guest_id;
    if (!guestId) {
      need(typeof input.guest_name === "string" && input.guest_name.trim(), "guest_name is required");
      guestId = Number(db.prepare("INSERT INTO guests (name, phone, email, state, nationality, tax_id, company) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(input.guest_name.trim(), input.phone ?? "", input.email ?? "", input.state ?? "", input.nationality ?? "", input.tax_id ?? "", input.company ?? "").lastInsertRowid);
    } else {
      const g = db.prepare("SELECT blacklisted FROM guests WHERE id = ?").get(guestId);
      need(g, "Guest not found", 404, "not_found");
      need(!g.blacklisted || input.override_restrictions, "This guest is on the do-not-book list", 403, "blacklisted");
    }
    if (input.account_id) need(db.prepare("SELECT 1 FROM accounts WHERE id = ? AND active = 1").get(input.account_id), "Account not found", 404, "not_found");

    const code = "R" + String(nextCounter(db, "reservation_counter")).padStart(6, "0");
    let id;
    try {
      id = Number(db.prepare(
        `INSERT INTO reservations (code, guest_id, room_type_id, check_in, check_out, adults, children, rate_per_night, source, notes, created_at, account_id, rate_plan_id, external_ref, checkin_token, hold_expires_at, promo_code, prefs, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(code, guestId, type.id, check_in, check_out, adults, children, rate,
        input.source ?? "direct", input.notes ?? "", new Date().toISOString(), input.account_id ?? null, planId, input.external_ref ?? null, randomBytes(16).toString("hex"),
        input.hold_minutes > 0 ? new Date(Date.now() + input.hold_minutes * 60000).toISOString() : null, promoCode, cleanTags(input.prefs ?? db.prepare("SELECT room_prefs FROM guests WHERE id = ?").get(guestId)?.room_prefs ?? ""), input.group_id ?? null).lastInsertRowid);
    } catch (e) {
      if (/idx_res_external|external_ref/.test(e.message)) throw new AppError("A reservation with this external reference already exists", 409, "duplicate_external_ref");
      throw e;
    }
    copyPlanPackages(db, id, planId);
    db.prepare("UPDATE reservations SET policy_json = ? WHERE id = ?").run(termsFor(db, planId), id);
    const insNight = db.prepare("INSERT INTO reservation_nights (reservation_id, date, rate) VALUES (?, ?, ?)");
    for (const n of nights) insNight.run(id, n.date, n.rate);
    const folioId = createFolio(db, { reservation_id: id, guest_id: guestId, label: "Main" });
    audit(db, user?.id, "reservation.create", "reservation", id, { code, check_in, check_out, rate });
    return { id, code, folio_id: folioId };
  });
}

/** Cancel online bookings that were held but never confirmed. Returns how many were released. */
export function expireHolds(db) {
  const now = new Date().toISOString();
  const rows = db.prepare("SELECT id, code FROM reservations WHERE status = 'reserved' AND hold_expires_at IS NOT NULL AND hold_expires_at <= ?").all(now);
  if (!rows.length) return 0;
  return tx(db, () => {
    for (const r of rows) {
      db.prepare("UPDATE reservations SET status = 'cancelled', notes = notes || ? WHERE id = ? AND status = 'reserved' AND hold_expires_at <= ?").run(" [hold expired]", r.id, now);
      audit(db, null, "reservation.hold_expired", "reservation", r.id, r.code);
    }
    return rows.length;
  });
}

/** Turn a held booking into a firm one (guest confirmed, or the desk did). */
export function confirmHold(db, user, id) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(!(r.status === "cancelled" && r.hold_expires_at), "This hold has expired. Please search again.", 410, "hold_expired");
    need(r.status === "reserved", `Reservation is ${r.status}`, 409, "conflict");
    if (!r.hold_expires_at) return { id, code: r.code, already: true };
    need(r.hold_expires_at > new Date().toISOString(), "This hold has expired. Please search again.", 410, "hold_expired");
    // rooms booked together are confirmed together: the siblings share the same hold, so one confirmation firms them all
    const ids = r.booking_ref ? db.prepare("SELECT id FROM reservations WHERE booking_ref = ? AND status = 'reserved' AND hold_expires_at IS NOT NULL").all(r.booking_ref).map((x) => x.id) : [id];
    for (const x of ids) { db.prepare("UPDATE reservations SET hold_expires_at = NULL WHERE id = ?").run(x); audit(db, user?.id, "reservation.confirm_hold", "reservation", x, r.code); }
    return { id, code: r.code, already: false, confirmed: ids.length };
  });
}

export function getReservation(db, id) {
  const r = db.prepare(
    `SELECT r.*, g.name guest_name, g.phone, g.email, t.name room_type, rm.number room_number
     FROM reservations r JOIN guests g ON g.id = r.guest_id JOIN room_types t ON t.id = r.room_type_id
     LEFT JOIN rooms rm ON rm.id = r.room_id WHERE r.id = ?`).get(id);
  need(r, "Reservation not found", 404, "not_found");
  r.policy = r.status === "reserved" ? (({ policy, ...rest }) => ({ ...rest, text: policyText(policy), ...policy }))(feeNow(db, r)) : null;
  r.linked = r.booking_ref ? db.prepare(`SELECT x.id, x.code, x.status, x.check_in, x.check_out, t.name room_type FROM reservations x JOIN room_types t ON t.id = x.room_type_id WHERE x.booking_ref = ? AND x.id != ? ORDER BY x.id`).all(r.booking_ref, id) : [];
  r.folios = db.prepare("SELECT id, label, status, invoice_no FROM folios WHERE reservation_id = ?").all(id)
    .map((f) => ({ ...f, balance: folioBalance(db, f.id) }));
  return r;
}

export function checkIn(db, user, id, roomId) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "reserved", `Reservation is ${r.status}, cannot check in`, 409, "conflict");
    need(!r.hold_expires_at, "This online booking is still an unconfirmed hold. Confirm it first.", 409, "unconfirmed_hold");
    const today = businessDate(db);
    need(r.check_in <= today, `Arrival is ${r.check_in}; business date is ${today}`, 409, "too_early");
    need(r.check_out > today, "Stay has already ended", 409, "conflict");
    const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId);
    need(room && room.active && room.room_type_id === r.room_type_id, "Choose a room of the booked room type", 400);
    need(room.hk_status !== "dirty", `Room ${room.number} is dirty; housekeeping must clean it first`, 409, "room_not_ready");
    need(!(room.ooo_from && room.ooo_from <= today && (!room.ooo_to || today < room.ooo_to)), `Room ${room.number} is out of order`, 409, "room_not_ready");
    const clash = db.prepare("SELECT code FROM reservations WHERE room_id = ? AND status = 'checked_in'").get(roomId);
    need(!clash, `Room ${room.number} is occupied by ${clash?.code}`, 409, "conflict");
    db.prepare("UPDATE reservations SET status = 'checked_in', room_id = ?, checked_in_at = ? WHERE id = ?").run(roomId, new Date().toISOString(), id);
    audit(db, user?.id, "reservation.check_in", "reservation", id, { room: room.number });
    return getReservation(db, id);
  });
}

export function checkOut(db, user, id) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "checked_in", `Reservation is ${r.status}, cannot check out`, 409, "conflict");
    const folios = db.prepare("SELECT id FROM folios WHERE reservation_id = ? AND status = 'open'").all(id);
    const owing = folios.map((f) => ({ id: f.id, balance: folioBalance(db, f.id) })).filter((f) => f.balance !== 0);
    if (owing.length) throw new AppError(`Settle the folio before check-out. Outstanding: ${owing.map((f) => `#${f.id}: ${f.balance}`).join(", ")}`, 409, "balance_due");
    for (const f of folios) closeFolioIfSettled(db, f.id);
    db.prepare("UPDATE reservations SET status = 'checked_out', checked_out_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    db.prepare("UPDATE rooms SET hk_status = 'dirty' WHERE id = ?").run(r.room_id);
    audit(db, user?.id, "reservation.check_out", "reservation", id);
    return getReservation(db, id);
  });
}

export function cancelReservation(db, user, id, { fee, reason = "" } = {}) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "reserved", `Only unarrived reservations can be cancelled (status: ${r.status})`, 409, "conflict");
    const folio = db.prepare("SELECT id FROM folios WHERE reservation_id = ? ORDER BY id LIMIT 1").get(id);
    const f = feeNow(db, r), auto = fee === undefined || fee === null;
    const feeAmt = auto ? f.cancel_fee : int(fee, "fee"); // omitted fee = the booking's policy; an explicit amount (including 0, a waiver) is the desk's decision and is logged
    if (feeAmt > 0) postCharge(db, user, { folio_id: folio.id, dept: "cancellation", description: `Cancellation fee ${r.code}`, unit_amount: feeAmt });
    db.prepare("UPDATE reservations SET status = 'cancelled', notes = notes || ? WHERE id = ?").run(reason ? ` [cancelled: ${reason}]` : "", id);
    const balance = folioBalance(db, folio.id);
    if (balance === 0) closeFolioIfSettled(db, folio.id);
    audit(db, user?.id, "reservation.cancel", "reservation", id, { fee: feeAmt, policy_fee: f.cancel_fee, overridden: !auto && feeAmt !== f.cancel_fee, reason });
    // balance < 0 means a deposit is held and a refund (payment with method "refund") is due; the folio stays open.
    return { id, status: "cancelled", folio_id: folio.id, folio_balance: balance, refund_due: balance < 0 ? -balance : 0 };
  });
}

export function setHousekeeping(db, user, roomId, status) {
  need(["clean", "dirty", "inspected"].includes(status), "status must be clean, dirty or inspected");
  const info = db.prepare("UPDATE rooms SET hk_status = ? WHERE id = ?").run(status, roomId);
  need(info.changes === 1, "Room not found", 404, "not_found");
  audit(db, user?.id, "housekeeping.status", "room", roomId, status);
}

export function roomBoard(db) {
  const today = businessDate(db);
  return db.prepare(
    `SELECT rm.id, rm.number, rm.floor, rm.floor_id, rm.features, rm.plan_x, rm.plan_y, rm.plan_w, rm.plan_h, rm.dnd, t.id room_type_id, t.color, rm.hk_status, t.name room_type, rm.ooo_from, rm.ooo_to, rm.ooo_reason,
       (SELECT r.code || ' · ' || g.name FROM reservations r JOIN guests g ON g.id = r.guest_id
         WHERE r.room_id = rm.id AND r.status = 'checked_in') occupant,
       (SELECT r.check_out FROM reservations r WHERE r.room_id = rm.id AND r.status = 'checked_in') departs
     FROM rooms rm JOIN room_types t ON t.id = rm.room_type_id WHERE rm.active = 1 ORDER BY rm.number`).all()
    .map((r) => ({
      ...r,
      state: r.ooo_from && r.ooo_from <= today && (!r.ooo_to || today < r.ooo_to) ? "out_of_order" : r.occupant ? "occupied" : "vacant",
      needs_cleaning: r.hk_status === "dirty",
    }));
}

// ---------------------------------------------------------------------------------------------
// Changes to existing bookings
// ---------------------------------------------------------------------------------------------

function replaceNights(db, id, nights) {
  db.prepare("DELETE FROM reservation_nights WHERE reservation_id = ?").run(id);
  const ins = db.prepare("INSERT INTO reservation_nights (reservation_id, date, rate) VALUES (?, ?, ?)");
  for (const n of nights) ins.run(id, n.date, n.rate);
  const avg = Math.round(nights.reduce((a, n) => a + n.rate, 0) / nights.length);
  db.prepare("UPDATE reservations SET rate_per_night = ? WHERE id = ?").run(avg, id);
}

/**
 * Modify a reservation. Unarrived: dates, room type, guests, rate plan, rate, account, notes. In house: check-out date
 * (extend or shorten), guests, notes, and a new rate for the nights that have not been posted yet.
 */
export function modifyReservation(db, user, id, patch) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "reserved" || r.status === "checked_in", `A ${r.status} reservation cannot be changed`, 409, "conflict");
    const today = businessDate(db);
    const inHouse = r.status === "checked_in";
    if (inHouse) need(patch.check_in === undefined || patch.check_in === r.check_in, "Arrival date cannot change after check-in", 409, "conflict");
    if (inHouse) need(patch.room_type_id === undefined || patch.room_type_id === r.room_type_id, "Use a room move to change room type after check-in", 409, "conflict");

    const ci = patch.check_in ?? r.check_in, co = patch.check_out ?? r.check_out;
    need(isDate(ci) && isDate(co) && co > ci, "Check-out must be after check-in");
    if (!inHouse) need(ci >= today, `Check-in cannot be before the current business date (${today})`);
    if (inHouse) need(co > today, "An in-house guest must stay at least until the next business date; use check-out to leave today", 409, "conflict");
    const typeId = patch.room_type_id ?? r.room_type_id;
    const type = db.prepare("SELECT * FROM room_types WHERE id = ?").get(typeId);
    need(type, "Room type not found", 404, "not_found");
    const adults = int(patch.adults ?? r.adults, "adults", { min: 1 }), children = int(patch.children ?? r.children, "children");
    need(adults <= type.max_adults && children <= type.max_children, `${type.name} sleeps at most ${type.max_adults} adults and ${type.max_children} children`);
    const planId = patch.rate_plan_id === undefined ? r.rate_plan_id : patch.rate_plan_id;

    const datesChanged = ci !== r.check_in || co !== r.check_out, typeChanged = typeId !== r.room_type_id, planChanged = planId !== r.rate_plan_id;
    if ((datesChanged || typeChanged || planChanged) && !patch.override_restrictions && !inHouse) checkRestrictions(db, typeId, planId, ci, co);
    if (datesChanged || typeChanged) {
      const from = inHouse ? r.check_out : ci;
      if (!inHouse || co > r.check_out) {
        const avail = roomTypeAvailability(db, typeId, inHouse ? r.check_out : ci, inHouse ? co : co, id, { groupId: r.group_id ?? 0 });
        if (avail.min_available < 1) throw new AppError(`No ${type.name} rooms available on ${avail.nights.find((n) => n.available < 1).date}`, 409, "no_availability");
      }
      void from;
    }

    // rebuild nightly rates: keep rates of surviving nights, quote the new ones, unless a flat rate is given
    const flat = patch.rate_per_night == null ? null : int(patch.rate_per_night, "rate_per_night");
    const existing = new Map(db.prepare("SELECT date, rate FROM reservation_nights WHERE reservation_id = ?").all(id).map((n) => [n.date, n.rate]));
    const occChanged = adults !== r.adults || children !== r.children;
    const quoted = quote(db, typeId, planId, ci, co, { adults, children, account_id: patch.account_id === undefined ? r.account_id : patch.account_id });
    const nights = quoted.map((q) => {
      const posted = db.prepare("SELECT 1 FROM folio_lines WHERE ref = ?").get(`room:${id}:${q.date}`);
      if (posted) return { date: q.date, rate: existing.get(q.date) ?? q.rate };
      if (flat != null && q.date >= (inHouse ? today : ci)) return { date: q.date, rate: flat };
      if (!typeChanged && !planChanged && !occChanged && existing.has(q.date)) return { date: q.date, rate: existing.get(q.date) };
      return q;
    });
    replaceNights(db, id, nights);
    // keep room holds honest: an in-house stay that grows takes the room from an unarrived booking that held it; an unarrived booking whose
    // new dates or type no longer fit its held room loses the hold (the booking stays); out of order blocks an extension outright
    const released = [];
    const release = (rid, code, reason) => { db.prepare("UPDATE reservations SET room_id = NULL WHERE id = ?").run(rid); audit(db, user?.id, "reservation.room_released", "reservation", rid, { reason }); released.push({ id: rid, code, reason }); };
    if (r.room_id && (datesChanged || typeChanged)) {
      const clash = roomClash(db, r.room_id, id, ci, co);
      if (inHouse) {
        need(!clash.ooo, `Room ${clash.room.number} is out of order on ${clash.ooo}`, 409, "room_not_ready");
        for (const o of clash.other) { need(o.status === "reserved", `Room ${clash.room.number} is in use by ${o.code}`, 409, "room_taken"); release(o.id, o.code, `the stay of ${r.code} was extended`); }
      } else if (typeChanged || clash.other.length || clash.ooo) release(id, r.code, typeChanged ? "room type changed" : "room no longer free on the new dates");
    }
    db.prepare("UPDATE reservations SET check_in = ?, check_out = ?, room_type_id = ?, adults = ?, children = ?, rate_plan_id = ?, notes = ?, account_id = ?, prefs = ? WHERE id = ?")
      .run(ci, co, typeId, adults, children, planId, patch.notes ?? r.notes, patch.account_id === undefined ? r.account_id : patch.account_id, patch.prefs === undefined ? r.prefs : cleanTags(patch.prefs), id);
    audit(db, user?.id, "reservation.modify", "reservation", id, { from: { ci: r.check_in, co: r.check_out, type: r.room_type_id }, to: { ci, co, type: typeId, flat } });
    return { ...getReservation(db, id), released };
  });
}

/** Move an in-house guest to another room. Old room becomes dirty; future nights may be re-priced. */
export function moveRoom(db, user, id, { room_id, reason = "", rate_per_night }) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "checked_in", "Only in-house guests can be moved", 409, "conflict");
    need(r.room_id !== room_id, "The guest is already in that room");
    const today = businessDate(db);
    const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(room_id);
    need(room && room.active, "Room not found", 404, "not_found");
    need(room.hk_status !== "dirty", `Room ${room.number} is dirty`, 409, "room_not_ready");
    need(!(room.ooo_from && room.ooo_from <= today && (!room.ooo_to || today < room.ooo_to)), `Room ${room.number} is out of order`, 409, "room_not_ready");
    need(!db.prepare("SELECT 1 FROM reservations WHERE room_id = ? AND status = 'checked_in'").get(room_id), `Room ${room.number} is occupied`, 409, "conflict");
    if (room.room_type_id !== r.room_type_id) {
      const avail = roomTypeAvailability(db, room.room_type_id, today, r.check_out, id);
      if (avail.min_available < 1) throw new AppError("No availability of that room type for the rest of the stay", 409, "no_availability");
      db.prepare("UPDATE reservations SET room_type_id = ? WHERE id = ?").run(room.room_type_id, id);
    }
    if (rate_per_night != null) {
      const rate = int(rate_per_night, "rate_per_night");
      db.prepare("UPDATE reservation_nights SET rate = ? WHERE reservation_id = ? AND date >= ?").run(rate, id, today);
      const all = db.prepare("SELECT date, rate FROM reservation_nights WHERE reservation_id = ?").all(id);
      db.prepare("UPDATE reservations SET rate_per_night = ? WHERE id = ?").run(Math.round(all.reduce((a, n) => a + n.rate, 0) / all.length), id);
    }
    db.prepare("UPDATE reservations SET room_id = ? WHERE id = ?").run(room_id, id);
    if (r.room_id) db.prepare("UPDATE rooms SET hk_status = 'dirty' WHERE id = ?").run(r.room_id);
    db.prepare("INSERT INTO room_moves (reservation_id, from_room_id, to_room_id, business_date, reason, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, r.room_id, room_id, today, reason, user?.id ?? null, new Date().toISOString());
    audit(db, user?.id, "reservation.room_move", "reservation", id, { to: room.number, reason });
    return getReservation(db, id);
  });
}

/** Mark an unarrived booking as a no-show, release its inventory, and optionally charge a fee. */
export function markNoShow(db, user, id, { fee, reason = "" } = {}) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "reserved", `Only unarrived reservations can be no-shows (status: ${r.status})`, 409, "conflict");
    need(r.check_in <= businessDate(db), "The arrival date has not been reached", 409, "too_early");
    const folio = db.prepare("SELECT id FROM folios WHERE reservation_id = ? ORDER BY id LIMIT 1").get(id);
    const f = feeNow(db, r), auto = fee === undefined || fee === null;
    const feeAmt = auto ? f.noshow_fee : int(fee, "fee");
    if (feeAmt > 0) postCharge(db, user, { folio_id: folio.id, dept: "no_show", description: `No-show fee ${r.code}`, unit_amount: feeAmt });
    db.prepare("UPDATE reservations SET status = 'no_show', no_show_at = ?, notes = notes || ? WHERE id = ?").run(new Date().toISOString(), reason ? ` [no-show: ${reason}]` : "", id);
    const balance = folioBalance(db, folio.id);
    if (balance === 0) closeFolioIfSettled(db, folio.id);
    audit(db, user?.id, "reservation.no_show", "reservation", id, { fee: feeAmt, policy_fee: f.noshow_fee, overridden: !auto && feeAmt !== f.noshow_fee });
    return { id, status: "no_show", folio_id: folio.id, folio_balance: balance, refund_due: balance < 0 ? -balance : 0 };
  });
}

/** Book for today and optionally check in to a room in one step. */
export function walkIn(db, user, input) {
  return tx(db, () => {
    const today = businessDate(db);
    const res = createReservation(db, user, { ...input, check_in: today, source: input.source ?? "walk-in" });
    if (input.room_id) checkIn(db, user, res.id, input.room_id);
    return res;
  });
}

