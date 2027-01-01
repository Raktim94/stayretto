// Upsells (#22): early check-in and late check-out fees by time-of-day tier, and room upgrades (paid or complimentary) with offers and a report.
// Times use the hotel's clock. Fee tiers: "early_checkin: arriving before HH:MM costs ..." (the earliest tier above the arrival time wins) and
// "late_checkout: leaving after HH:MM costs ..." (the latest tier at or below the departure time wins). A fee is a percent (basis points) of the night's rate or a fixed amount.
import { AppError, audit, businessDate, getSetting, int, need, tx } from "./db.js";
import { hotelZone, localNow } from "./clock.js";
import { moveRoom, modifyReservation, roomTypeAvailability } from "./stays.js";
import { quote } from "./pricing.js";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function setFeeTier(db, user, b) {
  need(["early_checkin", "late_checkout"].includes(b.kind), "kind must be early_checkin or late_checkout");
  need(typeof b.time === "string" && HHMM.test(b.time), "time must be HH:MM (24 hours)");
  need(["percent", "fixed"].includes(b.fee_kind), "fee_kind must be percent or fixed");
  const value = int(b.value, "value", { min: 0, max: b.fee_kind === "percent" ? 100000 : Number.MAX_SAFE_INTEGER });
  db.prepare("INSERT INTO fee_tiers (kind, time, fee_kind, value) VALUES (?, ?, ?, ?) ON CONFLICT(kind, time) DO UPDATE SET fee_kind = excluded.fee_kind, value = excluded.value").run(b.kind, b.time, b.fee_kind, value);
  audit(db, user?.id, "fee.tier", "settings", b.kind, { time: b.time, fee_kind: b.fee_kind, value });
  return listFeeTiers(db);
}
export function removeFeeTier(db, user, kind, time) {
  const info = db.prepare("DELETE FROM fee_tiers WHERE kind = ? AND time = ?").run(kind, time);
  need(info.changes === 1, "Tier not found", 404, "not_found");
  audit(db, user?.id, "fee.tier_removed", "settings", kind, { time });
  return listFeeTiers(db);
}
export const listFeeTiers = (db) => db.prepare("SELECT kind, time, fee_kind, value FROM fee_tiers ORDER BY kind, time").all();

const nightRate = (db, r, date) => db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? AND date = ?").get(r.id, date)?.rate ?? r.rate_per_night;
const feeOf = (t, rate) => (t.fee_kind === "percent" ? Math.round((rate * t.value) / 10000) : t.value);
const clock = (db, now) => localNow(hotelZone(db), now).time;

/** Fee for arriving early today. { amount, tier_time, applies } (amount 0 when nothing is due). */
export function earlyFee(db, r, now = new Date()) {
  const std = getSetting(db, "checkin_time") || "14:00", t = clock(db, now);
  if (r.check_in !== businessDate(db) || t >= std) return { amount: 0, applies: false };
  const tier = db.prepare("SELECT * FROM fee_tiers WHERE kind = 'early_checkin' AND time > ? AND time <= ? ORDER BY time LIMIT 1").get(t, std);
  return tier ? { amount: feeOf(tier, nightRate(db, r, r.check_in)), tier_time: tier.time, applies: true, standard_time: std } : { amount: 0, applies: false };
}
/** Fee for leaving after the standard departure time on the booked departure day. */
export function lateFee(db, r, now = new Date()) {
  const std = getSetting(db, "checkout_time") || "12:00", t = clock(db, now);
  if (r.check_out !== businessDate(db) || t <= std) return { amount: 0, applies: false };
  const tier = db.prepare("SELECT * FROM fee_tiers WHERE kind = 'late_checkout' AND time <= ? ORDER BY time DESC LIMIT 1").get(t);
  const last = new Date(Date.parse(r.check_out + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
  return tier ? { amount: feeOf(tier, nightRate(db, r, last)), tier_time: tier.time, applies: true, standard_time: std } : { amount: 0, applies: false };
}

/** Apply the desk's decision about a fee: charge it (a folio line) or waive it (needs a reason, logged). `postCharge` is passed in to avoid an import cycle. */
export function settleFee(db, user, { reservation, folioId, fee, decision, dept, label, postCharge }) {
  if (!fee.amount) return null;
  need(decision && typeof decision === "object", `Decide on the ${label} fee (${fee.amount}): send { charge: true } or { charge: false, reason }`, 409, "fee_decision_required");
  if (decision.charge) return postCharge(db, user, { folio_id: folioId, dept, description: `${label[0].toUpperCase()}${label.slice(1)} fee`, unit_amount: fee.amount });
  need(typeof decision.reason === "string" && decision.reason.trim().length >= 3, `A reason is required to waive the ${label} fee`);
  audit(db, user?.id, "fee.waived", "reservation", reservation.id, { dept, amount: fee.amount, reason: decision.reason.trim().slice(0, 120) });
  return null;
}

/** Higher-priced room types free for the whole remaining stay, with the price difference. */
export function upgradeOffers(db, id) {
  const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
  need(r, "Reservation not found", 404, "not_found");
  need(["reserved", "checked_in"].includes(r.status), "Only bookings that have not left can be upgraded", 409, "conflict");
  const from = r.status === "checked_in" ? businessDate(db) : r.check_in;
  const cur = db.prepare("SELECT base_rate FROM room_types WHERE id = ?").get(r.room_type_id);
  const nights = Math.round((Date.parse(r.check_out) - Date.parse(from)) / 864e5);
  return db.prepare("SELECT * FROM room_types WHERE base_rate > ? ORDER BY base_rate").all(cur.base_rate).flatMap((t) => {
    if (roomTypeAvailability(db, t.id, from, r.check_out, 0, { groupId: r.group_id ?? 0 }).min_available < 1) return [];
    const q = quote(db, t.id, r.rate_plan_id, from, r.check_out, { adults: r.adults, children: r.children }), avg = Math.round(q.reduce((a, n) => a + n.rate, 0) / q.length);
    return [{ room_type_id: t.id, name: t.name, new_rate: avg, difference_per_night: avg - r.rate_per_night, total_difference: (avg - r.rate_per_night) * nights, nights }];
  });
}

/** Upgrade a booking. mode "paid" re-prices the remaining nights at the new type's rate; "complimentary" keeps the current rate (needs a reason). In-house guests need a room of the new type. */
export function upgradeReservation(db, user, id, { room_type_id, mode, reason = "", room_id }) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(["paid", "complimentary"].includes(mode), "mode must be paid or complimentary");
    if (mode === "complimentary") need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required for a complimentary upgrade");
    const to = db.prepare("SELECT * FROM room_types WHERE id = ?").get(room_type_id);
    need(to, "Room type not found", 404, "not_found");
    const cur = db.prepare("SELECT * FROM room_types WHERE id = ?").get(r.room_type_id);
    need(to.base_rate > cur.base_rate, "That is not an upgrade (the new room type must cost more)");
    const inHouse = r.status === "checked_in";
    const from = inHouse ? businessDate(db) : r.check_in;
    const nights = Math.round((Date.parse(r.check_out) - Date.parse(from)) / 864e5);
    const before = db.prepare("SELECT COALESCE(SUM(rate), 0) s FROM reservation_nights WHERE reservation_id = ? AND date >= ?").get(id, from).s;
    let out;
    if (inHouse) {
      need(room_id, "Choose the room the guest moves to");
      const q = quote(db, to.id, r.rate_plan_id, from, r.check_out, { adults: r.adults, children: r.children }), avg = Math.round(q.reduce((a, n) => a + n.rate, 0) / q.length);
      out = moveRoom(db, user, id, { room_id, reason: `upgrade to ${to.name}`, rate_per_night: mode === "paid" ? avg : r.rate_per_night });
    } else {
      out = modifyReservation(db, user, id, { room_type_id: to.id, ...(mode === "complimentary" && { rate_per_night: r.rate_per_night }) });
    }
    const after = db.prepare("SELECT COALESCE(SUM(rate), 0) s FROM reservation_nights WHERE reservation_id = ? AND date >= ?").get(id, from).s;
    audit(db, user?.id, "reservation.upgrade", "reservation", id, { from: cur.name, to: to.name, mode, reason: reason.trim().slice(0, 120), delta: after - before, nights });
    return out;
  });
}

export function upsellReport(db, from, to) {
  const fees = db.prepare("SELECT dept, COUNT(*) n, COALESCE(SUM(amount), 0) amount FROM folio_lines WHERE kind = 'charge' AND dept IN ('early_checkin','late_checkout') AND reverses_id IS NULL AND business_date >= ? AND business_date <= ? GROUP BY dept").all(from, to);
  const ups = db.prepare("SELECT detail FROM audit_log WHERE action = 'reservation.upgrade' AND substr(ts, 1, 10) >= ? AND substr(ts, 1, 10) <= ?").all(from, to).map((x) => JSON.parse(x.detail));
  return { from, to, fees, upgrades: { count: ups.length, complimentary: ups.filter((u) => u.mode === "complimentary").length, revenue_delta: ups.reduce((a, u) => a + (u.mode === "paid" ? u.delta : 0), 0)} };
}
void AppError;
