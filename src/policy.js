// Booking policies (#20): cancellation and no-show fees, deposits, and automatic cancellation of unpaid bookings.
// A rate plan carries a policy; bookings on the standard rate use the hotel default (settings). Deadlines are evaluated on the
// hotel's own clock (time zone setting) against the arrival date at `checkin_time`, so "free until 48 h before arrival" means local time.
import { AppError, audit, getSetting, int, need } from "./db.js";
import { hotelZone, localNow } from "./clock.js";
import { extrasTotal } from "./packages.js";

export const FEE_KINDS = ["none", "first_night", "percent", "fixed"];
const FIELDS = ["cancel_free_hours", "cancel_fee_kind", "cancel_fee_value", "noshow_fee_kind", "noshow_fee_value", "deposit_bp", "deposit_due_hours"];

/** Validate and normalise policy input (from a rate plan or the hotel default). `null` for cancel_free_hours means "no policy: always free". */
export function cleanPolicy(b = {}) {
  const kind = (v, name) => { const k = v ?? "none"; need(FEE_KINDS.includes(k), `${name}: ${FEE_KINDS.join(" | ")}`); return k; };
  const free = b.cancel_free_hours == null || b.cancel_free_hours === "" ? null : int(b.cancel_free_hours, "cancel_free_hours", { min: 0, max: 24 * 365 });
  const ck = kind(b.cancel_fee_kind, "cancel_fee_kind"), nk = kind(b.noshow_fee_kind, "noshow_fee_kind");
  const val = (k, v, name) => (k === "percent" ? int(v ?? 0, name, { max: 10000 }) : k === "fixed" ? int(v ?? 0, name) : 0);
  return { cancel_free_hours: free, cancel_fee_kind: ck, cancel_fee_value: val(ck, b.cancel_fee_value, "cancel_fee_value"), noshow_fee_kind: nk, noshow_fee_value: val(nk, b.noshow_fee_value, "noshow_fee_value"),
    deposit_bp: int(b.deposit_bp ?? 0, "deposit_bp", { max: 10000 }), deposit_due_hours: int(b.deposit_due_hours ?? 24, "deposit_due_hours", { min: 1, max: 24 * 60 }) };
}

/** The terms a new booking on this rate plan gets, as JSON to store on the booking. */
export function termsFor(db, ratePlanId) {
  const { source, ...p } = policyFor(db, { rate_plan_id: ratePlanId ?? null });
  return JSON.stringify(p);
}

export function defaultPolicy(db) {
  try { return cleanPolicy(JSON.parse(getSetting(db, "default_policy") || "{}")); } catch { return cleanPolicy({}); }
}

/** The policy that applies to a reservation row: its rate plan's if the plan sets one, else the hotel default. */
export function policyFor(db, reservation) {
  if (reservation.policy_json) { try { return { ...cleanPolicy(JSON.parse(reservation.policy_json)), source: "booking terms" }; } catch { /* fall through to the live policy */ } }
  const plan = reservation.rate_plan_id ? db.prepare("SELECT * FROM rate_plans WHERE id = ?").get(reservation.rate_plan_id) : null;
  if (plan && plan.cancel_free_hours !== null && plan.cancel_free_hours !== undefined) return { ...cleanPolicy(plan), source: `rate plan ${plan.code}` };
  if (plan && plan.deposit_bp > 0) return { ...defaultPolicy(db), deposit_bp: plan.deposit_bp, deposit_due_hours: plan.deposit_due_hours, source: `rate plan ${plan.code}` };
  return { ...defaultPolicy(db), source: "hotel default" };
}

const minutes = (date, time) => Date.parse(`${date}T${time}:00Z`) / 60000; // both sides are "wall clock" strings, so UTC-naive arithmetic is consistent

/** Money facts about a reservation's stay. */
function stay(db, r) {
  const nights = db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? ORDER BY date").all(r.id);
  return { first: nights[0]?.rate ?? r.rate_per_night, total: nights.reduce((a, n) => a + n.rate, 0) || r.rate_per_night };
}
const feeOf = (kind, value, s) => (kind === "first_night" ? s.first : kind === "percent" ? Math.round((s.total * value) / 10000) : kind === "fixed" ? value : 0);

/** What cancelling (or a no-show) would cost right now, and when the free period ends. `now` can be passed for tests. */
export function feeNow(db, r, now = new Date()) {
  const p = policyFor(db, r), s = stay(db, r);
  const local = localNow(hotelZone(db), now), arrival = minutes(r.check_in, getSetting(db, "checkin_time") || "14:00");
  const freeUntil = p.cancel_free_hours === null ? null : arrival - p.cancel_free_hours * 60;
  const nowMin = minutes(local.date, local.time);
  const late = freeUntil !== null && nowMin >= freeUntil;
  return { policy: p, free_until: freeUntil === null ? null : new Date(freeUntil * 60000).toISOString().slice(0, 16).replace("T", " "), in_free_period: !late,
    cancel_fee: late ? feeOf(p.cancel_fee_kind, p.cancel_fee_value, s) : 0, noshow_fee: feeOf(p.noshow_fee_kind, p.noshow_fee_value, s),
    deposit_required: Math.round(((s.total + extrasTotal(db, r)) * p.deposit_bp) / 10000), deposit_due_by: p.deposit_bp > 0 ? new Date(Date.parse(r.created_at) + p.deposit_due_hours * 3600_000).toISOString() : null };
}

/** Plain-language policy for guests and staff. Amounts are formatted by the caller through `money`. */
export function policyText(p, money = (n) => String(n)) {
  const parts = [];
  if (p.cancel_free_hours === null) parts.push("Free cancellation until arrival.");
  else {
    const free = p.cancel_free_hours >= 48 && p.cancel_free_hours % 24 === 0 ? `${p.cancel_free_hours / 24} days` : `${p.cancel_free_hours} hours`;
    const what = { none: "no charge", first_night: "the first night is charged", percent: `${p.cancel_fee_value / 100}% of the stay is charged`, fixed: `${money(p.cancel_fee_value)} is charged` }[p.cancel_fee_kind];
    parts.push(`Free cancellation until ${p.cancel_free_hours === 0 ? "the arrival time" : free + " before arrival"}; after that ${what}.`);
  }
  if (p.noshow_fee_kind !== "none") parts.push(`No-show: ${{ first_night: "the first night is charged", percent: `${p.noshow_fee_value / 100}% of the stay is charged`, fixed: `${money(p.noshow_fee_value)} is charged` }[p.noshow_fee_kind]}.`);
  if (p.deposit_bp > 0) parts.push(`A deposit of ${p.deposit_bp / 100}% is due within ${p.deposit_due_hours} hours of booking, or the booking is cancelled.`);
  return parts.join(" ");
}

/** Cancel bookings whose deposit did not arrive in time. No fee is charged. Called every minute. */
export function enforceDeposits(db, cancelReservation, now = new Date()) {
  let n = 0;
  for (const r of db.prepare("SELECT * FROM reservations WHERE status = 'reserved' AND hold_expires_at IS NULL").all()) {
    const f = feeNow(db, r, now);
    if (!f.deposit_required || !f.deposit_due_by || Date.parse(f.deposit_due_by) > now.getTime()) continue;
    const paid = db.prepare("SELECT COALESCE(SUM(l.amount), 0) p FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.reservation_id = ? AND l.kind = 'payment'").get(r.id).p;
    if (paid >= f.deposit_required) continue;
    cancelReservation(db, null, r.id, { fee: 0, reason: "deposit not received in time" });
    audit(db, null, "reservation.auto_cancel_deposit", "reservation", r.id, { required: f.deposit_required, paid });
    n++;
  }
  return n;
}
