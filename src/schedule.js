// Booking payment schedules and term overrides for ordinary bookings (#20).
//  - Instalments: due dates and amounts on one booking, settled in order by the payments on its bills; reminders before and after each due date.
//  - Term override: a manager changes the cancellation / no-show / deposit terms frozen on one booking, with a reason; every change is kept in an append-only log.
import { addDays, audit, businessDate, int, isDate, need, tx } from "./db.js";
import { cleanPolicy, policyFor, policyText } from "./policy.js";
import { extrasTotal } from "./packages.js";
import { fmt } from "./docs.js";
import { queueReservationMessage } from "./messages.js";

const load = (db, id) => { const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id); need(r, "Reservation not found", 404, "not_found"); return r; };
const stayTotal = (db, r) => (db.prepare("SELECT COALESCE(SUM(rate), 0) t FROM reservation_nights WHERE reservation_id = ?").get(r.id).t || r.rate_per_night) + extrasTotal(db, r);

/** Replace the schedule of a booking. The instalments may not add up to more than the stay (rooms and extras). */
export function setSchedule(db, user, id, { schedule, remind_days }) {
  return tx(db, () => {
    const r = load(db, id);
    need(["reserved", "checked_in"].includes(r.status), "A payment schedule can only be set on a booking that has not left", 409, "conflict");
    const list = Array.isArray(schedule) ? schedule : []; need(list.length <= 12, "At most 12 instalments");
    const clean = list.map((x, i) => { need(isDate(x.due_date), `Instalment ${i + 1}: the due date must be a date (YYYY-MM-DD)`); need(x.due_date <= r.check_out, `Instalment ${i + 1}: due after the guest has left`);
      return { label: String(x.label ?? "").slice(0, 60), due_date: x.due_date, amount: int(x.amount, `instalment ${i + 1} amount`, { min: 1 }) }; }).sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0));
    const total = clean.reduce((a, x) => a + x.amount, 0), cap = stayTotal(db, r);
    need(total <= cap, `The instalments add up to more than the stay (${total} against ${cap})`);
    db.prepare("DELETE FROM booking_instalments WHERE reservation_id = ?").run(id);
    clean.forEach((x, i) => db.prepare("INSERT INTO booking_instalments (reservation_id, seq, label, due_date, amount) VALUES (?, ?, ?, ?, ?)").run(id, i + 1, x.label, x.due_date, x.amount));
    audit(db, user?.id, "booking.schedule", "reservation", id, { instalments: clean.length, total });
    return scheduleStatus(db, r);
  });
}

/** Instalments with what the booking's bills have received so far (payments settle the earliest instalments first). */
export function scheduleStatus(db, r, today = businessDate(db)) {
  let paid = db.prepare("SELECT COALESCE(SUM(l.amount), 0) p FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.reservation_id = ? AND l.kind = 'payment'").get(r.id).p;
  const rows = db.prepare("SELECT * FROM booking_instalments WHERE reservation_id = ? ORDER BY seq").all(r.id).map((d) => {
    const got = Math.max(0, Math.min(d.amount, paid)); paid -= got;
    return { seq: d.seq, label: d.label, due_date: d.due_date, amount: d.amount, paid: got, outstanding: d.amount - got, state: got >= d.amount ? "paid" : d.due_date < today ? "overdue" : "upcoming" };
  });
  return { instalments: rows, total: rows.reduce((a, x) => a + x.amount, 0), overdue: rows.filter((x) => x.state === "overdue").reduce((a, x) => a + x.outstanding, 0) };
}

/** Reminders (once each) 3 days before and after a missed due date. Nothing is cancelled: the desk decides, using the dashboard alert. */
export function scheduleTick(db, today = businessDate(db)) {
  let reminded = 0; const money = fmt(db);
  for (const r of db.prepare("SELECT * FROM reservations WHERE status IN ('reserved','checked_in') AND id IN (SELECT reservation_id FROM booking_instalments)").all()) {
    const sched = scheduleStatus(db, r, today);
    for (const d of sched.instalments) {
      if (d.state === "paid") continue;
      const row = db.prepare("SELECT id, reminded_at, overdue_reminded_at FROM booking_instalments WHERE reservation_id = ? AND seq = ?").get(r.id, d.seq);
      if (d.state === "upcoming" && !row.reminded_at && today >= addDays(d.due_date, -3)) {
        queueReservationMessage(db, r.id, "payment_reminder", `Payment reminder for booking ${r.code}`, `A payment of ${money(d.outstanding)} for booking ${r.code} is due on ${d.due_date}.`);
        db.prepare("UPDATE booking_instalments SET reminded_at = ? WHERE id = ?").run(new Date().toISOString(), row.id); reminded++;
      } else if (d.state === "overdue" && !row.overdue_reminded_at) {
        queueReservationMessage(db, r.id, "payment_overdue", `Payment overdue for booking ${r.code}`, `A payment of ${money(d.outstanding)} for booking ${r.code} was due on ${d.due_date} and has not been received. Please contact the hotel.`);
        db.prepare("UPDATE booking_instalments SET overdue_reminded_at = ? WHERE id = ?").run(new Date().toISOString(), row.id); reminded++;
      }
    }
  }
  return { reminded };
}
export const overdueBookings = (db) => db.prepare("SELECT * FROM reservations WHERE status IN ('reserved','checked_in') AND id IN (SELECT reservation_id FROM booking_instalments)").all().filter((r) => scheduleStatus(db, r).overdue > 0).length;

// ---- terms of one booking ----
const FIELDS = ["cancel_free_hours", "cancel_fee_kind", "cancel_fee_value", "noshow_fee_kind", "noshow_fee_value", "deposit_bp", "deposit_due_hours"];
const termsOf = (db, r) => { const { source, ...p } = policyFor(db, r); return p; };

export function bookingTerms(db, id) {
  const r = load(db, id), p = termsOf(db, r), money = fmt(db);
  return { terms: p, text: policyText(p, money), source: policyFor(db, r).source, log: db.prepare("SELECT l.id, l.at, l.kind, l.from_json, l.to_json, l.reason, u.name by_user FROM booking_terms_log l LEFT JOIN users u ON u.id = l.user_id WHERE l.reservation_id = ? ORDER BY l.id").all(id)
    .map((l) => ({ id: l.id, at: l.at, kind: l.kind, reason: l.reason, by_user: l.by_user, from: l.from_json ? JSON.parse(l.from_json) : null, to: JSON.parse(l.to_json) })) };
}

/** A manager changes the terms promised to one guest. The caller checks the permission; the reason is required; the old and new terms are logged and audited. */
export function overrideTerms(db, user, id, patch, reason) {
  return tx(db, () => {
    const r = load(db, id);
    need(r.status === "reserved", "Terms can only be changed on a booking that has not arrived", 409, "conflict");
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required");
    const before = termsOf(db, r);
    const merged = cleanPolicy({ ...before, ...Object.fromEntries(FIELDS.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]])) });
    need(JSON.stringify(merged) !== JSON.stringify(before), "Nothing changed: those are already this booking's terms", 409, "conflict");
    db.prepare("UPDATE reservations SET policy_json = ? WHERE id = ?").run(JSON.stringify(merged), id);
    db.prepare("INSERT INTO booking_terms_log (reservation_id, at, user_id, kind, from_json, to_json, reason) VALUES (?, ?, ?, 'override', ?, ?, ?)").run(id, new Date().toISOString(), user?.id ?? null, JSON.stringify(before), JSON.stringify(merged), reason.trim().slice(0, 300));
    audit(db, user?.id, "booking.terms_override", "reservation", id, { reason: reason.trim().slice(0, 300), from: before, to: merged });
    return bookingTerms(db, id);
  });
}
