// Rates and restrictions. A night's price is resolved as: matching rate rule (highest priority, then most recent start)
// for the room type and plan; else, for a derived plan, the parent's price adjusted; else the room type's base rate.
import { cleanPolicy } from "./policy.js";
import { AppError, addDays, audit, eachNight, int, isDate, need, nightsBetween, tx } from "./db.js";

const dow = (date) => (new Date(Date.parse(date + "T00:00:00Z")).getUTCDay() + 6) % 7; // Monday = 0
const inMask = (mask, date) => (mask & (1 << dow(date))) !== 0;

export function nightRate(db, roomTypeId, planId, date, depth = 0) {
  need(depth < 6, "Rate plan chain is too deep or circular");
  const rules = db.prepare(
    `SELECT amount FROM rate_rules WHERE room_type_id = ? AND rate_plan_id IS ? AND start_date <= ? AND end_date >= ?
     AND (dow_mask & ?) != 0 ORDER BY priority DESC, start_date DESC, id DESC LIMIT 1`).get(roomTypeId, planId ?? null, date, date, 1 << dow(date));
  if (rules) return rules.amount;
  if (planId) {
    const plan = db.prepare("SELECT * FROM rate_plans WHERE id = ? AND active = 1").get(planId);
    need(plan, "Rate plan not found or inactive", 404, "not_found");
    const parent = nightRate(db, roomTypeId, plan.derived_from ?? null, date, depth + 1);
    if (plan.adjust_type === "percent_bp") return Math.max(0, Math.round(parent * (10000 + plan.adjust_value) / 10000));
    if (plan.adjust_type === "fixed") return Math.max(0, parent + plan.adjust_value);
    return parent;
  }
  return db.prepare("SELECT base_rate FROM room_types WHERE id = ?").get(roomTypeId).base_rate;
}

/**
 * Prices for each night of a stay. The list rate (rules, plan, base) is reduced by the best length-of-stay tier, then extra adults and children beyond what the
 * room type includes are added (extras are not discounted). `occ` = { adults, children }; without it only the rate and the tier apply.
 * Each night: { date, rate, base (list rate), extra, los_pct_bp }.
 */
export function quote(db, roomTypeId, planId, checkIn, checkOut, occ = null) {
  const nights = nightsBetween(checkIn, checkOut);
  const t = db.prepare("SELECT included_adults, included_children, extra_adult_rate, extra_child_rate FROM room_types WHERE id = ?").get(roomTypeId);
  const tier = losTierFor(db, roomTypeId, planId, nights);
  const extraPerNight = occ && t?.included_adults > 0
    ? Math.max(0, (occ.adults ?? 1) - t.included_adults) * t.extra_adult_rate + Math.max(0, (occ.children ?? 0) - t.included_children) * t.extra_child_rate : 0;
  return [...eachNight(checkIn, checkOut)].map((date) => {
    // a negotiated rate for the booking's company is the price for that night: no other discount on top (length-of-stay tiers), extra-person charges still apply
    const contract = occ?.account_id ? accountRateFor(db, occ.account_id, roomTypeId, date) : null;
    if (contract !== null) return { date, rate: contract + extraPerNight, base: contract, extra: extraPerNight, los_pct_bp: 0, contract: true };
    const base = nightRate(db, roomTypeId, planId, date);
    const rate = (tier ? Math.round((base * (10000 - tier.pct_bp)) / 10000) : base) + extraPerNight;
    return { date, rate, base, extra: extraPerNight, los_pct_bp: tier?.pct_bp ?? 0 };
  });
}

// ---- negotiated (contract) rates for a company or agent account ----
export function accountRateFor(db, accountId, roomTypeId, date) {
  const row = db.prepare("SELECT amount FROM account_rates WHERE active = 1 AND account_id = ? AND room_type_id = ? AND start_date <= ? AND end_date >= ? AND (dow_mask & ?) != 0 ORDER BY start_date DESC, id DESC LIMIT 1")
    .get(accountId, roomTypeId, date, date, 1 << dow(date));
  return row ? row.amount : null;
}
export function addAccountRate(db, user, b) {
  need(db.prepare("SELECT 1 FROM accounts WHERE id = ? AND active = 1").get(b.account_id), "Account not found", 404, "not_found");
  need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(b.room_type_id), "Room type not found", 404, "not_found");
  need(isDate(b.start_date) && isDate(b.end_date) && b.end_date >= b.start_date, "Invalid date range");
  const id = Number(db.prepare("INSERT INTO account_rates (account_id, room_type_id, start_date, end_date, dow_mask, amount, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(b.account_id, b.room_type_id, b.start_date, b.end_date, int(b.dow_mask ?? 127, "dow_mask", { min: 1, max: 127 }), int(b.amount, "amount", { min: 0 }), String(b.note ?? "").slice(0, 120), new Date().toISOString()).lastInsertRowid);
  audit(db, user?.id, "account_rate.create", "account", b.account_id, { id, room_type_id: b.room_type_id, from: b.start_date, to: b.end_date, amount: b.amount });
  return id;
}
export const listAccountRates = (db, accountId) => db.prepare("SELECT r.*, t.name room_type FROM account_rates r JOIN room_types t ON t.id = r.room_type_id WHERE r.account_id = ? AND r.active = 1 ORDER BY r.start_date DESC, r.id DESC").all(accountId);
export function removeAccountRate(db, user, id) {
  const info = db.prepare("UPDATE account_rates SET active = 0 WHERE id = ? AND active = 1").run(id);
  need(info.changes === 1, "Contract rate not found", 404, "not_found");
  audit(db, user?.id, "account_rate.remove", "account_rate", id);
  return { ok: true };
}

// ---- length-of-stay tiers ----
export function losTierFor(db, roomTypeId, planId, nights) {
  return db.prepare(
    `SELECT * FROM los_tiers WHERE active = 1 AND min_nights <= ? AND (room_type_id IS NULL OR room_type_id = ?) AND (rate_plan_id IS NULL OR rate_plan_id IS ?)
     ORDER BY min_nights DESC, (room_type_id IS NOT NULL) + (rate_plan_id IS NOT NULL) DESC, pct_bp DESC LIMIT 1`).get(nights, roomTypeId, planId ?? null);
}
export function addLosTier(db, user, b) {
  const min = int(b.min_nights, "min_nights", { min: 2, max: 365 }), pct = int(b.pct_bp, "pct_bp", { min: 1, max: 10000 });
  if (b.room_type_id) need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(b.room_type_id), "Room type not found", 404, "not_found");
  if (b.rate_plan_id) need(db.prepare("SELECT 1 FROM rate_plans WHERE id = ?").get(b.rate_plan_id), "Rate plan not found", 404, "not_found");
  const id = Number(db.prepare("INSERT INTO los_tiers (room_type_id, rate_plan_id, min_nights, pct_bp) VALUES (?, ?, ?, ?)").run(b.room_type_id || null, b.rate_plan_id || null, min, pct).lastInsertRowid);
  audit(db, user?.id, "los_tier.create", "los_tier", id, { min_nights: min, pct_bp: pct, room_type_id: b.room_type_id ?? null, rate_plan_id: b.rate_plan_id ?? null });
  return id;
}
export function removeLosTier(db, user, id) {
  const info = db.prepare("UPDATE los_tiers SET active = 0 WHERE id = ? AND active = 1").run(id);
  need(info.changes === 1, "Tier not found", 404, "not_found");
  audit(db, user?.id, "los_tier.remove", "los_tier", id);
  return { ok: true };
}
export const listLosTiers = (db) => db.prepare("SELECT l.*, t.name room_type, p.code rate_plan FROM los_tiers l LEFT JOIN room_types t ON t.id = l.room_type_id LEFT JOIN rate_plans p ON p.id = l.rate_plan_id WHERE l.active = 1 ORDER BY l.min_nights, l.id").all();

// ---- bulk edit and grid ----
const maskOf = (m) => int(m ?? 127, "dow_mask", { min: 1, max: 127 });
/**
 * One edit for many room types and a date range (at most 366 days), optionally only on some weekdays.
 * Set a rate (a rate rule that beats earlier ones), and/or restrictions (stop_sell, cta, ctd, min_los, max_los), or `clear: true` to remove restrictions in the range
 * (whole days only: rows that straddle the range are split and the rest is kept).
 */
export function bulkEdit(db, user, b) {
  return tx(db, () => {
    need(Array.isArray(b.room_type_ids) && b.room_type_ids.length > 0, "Choose at least one room type");
    need(isDate(b.from) && isDate(b.to) && b.to >= b.from, "Choose a valid date range");
    need(nightsBetween(b.from, b.to) <= 365, "A single edit can cover at most 366 days");
    const mask = maskOf(b.dow_mask), ratePlan = b.rate_plan_id ?? null;
    const changes = { rate: b.rate != null, restrict: !!(b.stop_sell || b.cta || b.ctd || b.min_los != null || b.max_los != null), clear: !!b.clear };
    need(changes.rate || changes.restrict || changes.clear, "An edit must set a rate, set a restriction, or clear restrictions");
    if (changes.clear) need(mask === 127, "Clearing works on whole days only");
    for (const id of b.room_type_ids) need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(id), "Room type not found", 404, "not_found");
    const rrMax = db.prepare("SELECT COALESCE(MAX(id), 0) m FROM rate_rules").get().m, rsMax = db.prepare("SELECT COALESCE(MAX(id), 0) m FROM restrictions").get().m, removed = [];
    for (const id of b.room_type_ids) {
      if (changes.clear) {
        for (const r of db.prepare("SELECT * FROM restrictions WHERE room_type_id = ? AND rate_plan_id IS ? AND start_date <= ? AND end_date >= ?").all(id, ratePlan, b.to, b.from)) {
          removed.push(r); db.prepare("DELETE FROM restrictions WHERE id = ?").run(r.id);
          const keep = (s, e) => db.prepare("INSERT INTO restrictions (room_type_id, rate_plan_id, start_date, end_date, dow_mask, min_los, max_los, cta, ctd, stop_sell) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(r.room_type_id, r.rate_plan_id, s, e, r.dow_mask, r.min_los, r.max_los, r.cta, r.ctd, r.stop_sell);
          if (r.start_date < b.from) keep(r.start_date, addDays(b.from, -1));
          if (r.end_date > b.to) keep(addDays(b.to, 1), r.end_date);
        }
      }
      if (changes.rate) addRateRule(db, null, { room_type_id: id, rate_plan_id: ratePlan, start_date: b.from, end_date: b.to, dow_mask: mask, amount: b.rate, priority: 100, label: "Bulk edit" });
      if (changes.restrict) addRestriction(db, null, { room_type_id: id, rate_plan_id: ratePlan, start_date: b.from, end_date: b.to, dow_mask: mask, min_los: b.min_los ?? null, max_los: b.max_los ?? null, cta: b.cta, ctd: b.ctd, stop_sell: b.stop_sell });
    }
    audit(db, user?.id, "rates.bulk", "rates", "", { room_types: b.room_type_ids, from: b.from, to: b.to, dow_mask: mask, rate: b.rate ?? null, clear: !!b.clear, stop_sell: !!b.stop_sell, cta: !!b.cta, ctd: !!b.ctd, min_los: b.min_los ?? null, max_los: b.max_los ?? null });
    const summary = `${b.from} to ${b.to}${changes.rate ? `, rate ${b.rate}` : ""}${changes.clear ? ", clear restrictions" : ""}${changes.restrict ? ", restrictions" : ""} for ${b.room_type_ids.length} room type(s)`;
    const undo = { rules: db.prepare("SELECT id FROM rate_rules WHERE id > ?").all(rrMax).map((x) => x.id), restrictions: db.prepare("SELECT id FROM restrictions WHERE id > ?").all(rsMax).map((x) => x.id), removed };
    const edit = Number(db.prepare("INSERT INTO rate_edits (user_id, at, summary, undo_json) VALUES (?, ?, ?, ?)").run(user?.id ?? null, new Date().toISOString(), summary, JSON.stringify(undo)).lastInsertRowid);
    return { ok: true, room_types: b.room_type_ids.length, edit_id: edit };
  });
}

/** Undo the most recent bulk edit that has not been undone (one step at a time, newest first, so earlier edits are never restored over later ones). */
export function undoBulkEdit(db, user) {
  return tx(db, () => {
    const e = db.prepare("SELECT * FROM rate_edits WHERE undone_at IS NULL ORDER BY id DESC LIMIT 1").get();
    need(e, "There is no bulk edit to undo", 409, "conflict");
    const u = JSON.parse(e.undo_json);
    for (const id of u.rules) db.prepare("DELETE FROM rate_rules WHERE id = ?").run(id);
    for (const id of u.restrictions) db.prepare("DELETE FROM restrictions WHERE id = ?").run(id);
    for (const r of u.removed) db.prepare("INSERT INTO restrictions (id, room_type_id, rate_plan_id, start_date, end_date, dow_mask, min_los, max_los, cta, ctd, stop_sell) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.room_type_id, r.rate_plan_id, r.start_date, r.end_date, r.dow_mask, r.min_los, r.max_los, r.cta, r.ctd, r.stop_sell);
    db.prepare("UPDATE rate_edits SET undone_at = ?, undone_by = ? WHERE id = ?").run(new Date().toISOString(), user?.id ?? null, e.id);
    audit(db, user?.id, "rates.undo", "rates", e.id, { summary: e.summary, rules: u.rules.length, restrictions: u.restrictions.length, restored: u.removed.length });
    return { undone: e.id, summary: e.summary };
  });
}
export const listBulkEdits = (db) => db.prepare("SELECT e.id, e.at, e.summary, e.undone_at, u.name by_user FROM rate_edits e LEFT JOIN users u ON u.id = e.user_id ORDER BY e.id DESC LIMIT 10").all();

/** Rate and restrictions per room type and day, for the bulk-edit grid. */
export function rateGrid(db, from, days = 14, planId = null) {
  need(isDate(from), "from must be a date");
  days = Math.min(Math.max(Number(days) || 14, 1), 62);
  const to = addDays(from, days), dates = [...eachNight(from, to)];
  const rows = db.prepare("SELECT * FROM restrictions WHERE (rate_plan_id IS NULL OR rate_plan_id IS ?) AND start_date <= ? AND end_date >= ?").all(planId, to, from);
  return { from, to, days, dates, types: db.prepare("SELECT id, name FROM room_types ORDER BY base_rate").all().map((t) => ({ room_type_id: t.id, name: t.name, days: dates.map((d) => {
    const hit = rows.filter((r) => r.room_type_id === t.id && d >= r.start_date && d <= r.end_date && inMask(r.dow_mask, d));
    const mins = hit.map((r) => r.min_los).filter(Boolean), maxs = hit.map((r) => r.max_los).filter(Boolean);
    return { date: d, rate: nightRate(db, t.id, planId, d), stop_sell: hit.some((r) => r.stop_sell), cta: hit.some((r) => r.cta), ctd: hit.some((r) => r.ctd), min_los: mins.length ? Math.max(...mins) : null, max_los: maxs.length ? Math.min(...maxs) : null };
  }) })) };
}

/** Throws no_availability-style errors for closed-to-arrival/departure, stop-sell and length-of-stay rules. */
export function checkRestrictions(db, roomTypeId, planId, checkIn, checkOut) {
  const los = nightsBetween(checkIn, checkOut);
  const rows = db.prepare(
    `SELECT * FROM restrictions WHERE room_type_id = ? AND (rate_plan_id IS NULL OR rate_plan_id IS ?) AND start_date <= ? AND end_date >= ?`).all(roomTypeId, planId ?? null, checkOut, checkIn);
  const fail = (m) => { throw new AppError(m, 409, "restricted"); };
  for (const r of rows) {
    const applies = (d) => d >= r.start_date && d <= r.end_date && inMask(r.dow_mask, d);
    if (r.stop_sell) for (const d of eachNight(checkIn, checkOut)) if (applies(d)) fail(`Sales are stopped for this room type on ${d}`);
    if (applies(checkIn)) {
      if (r.cta) fail(`Closed to arrival on ${checkIn}`);
      if (r.min_los && los < r.min_los) fail(`Minimum stay is ${r.min_los} nights for arrival on ${checkIn}`);
      if (r.max_los && los > r.max_los) fail(`Maximum stay is ${r.max_los} nights for arrival on ${checkIn}`);
    }
    if (r.ctd && applies(checkOut)) fail(`Closed to departure on ${checkOut}`);
  }
}

export function addRateRule(db, user, b) {
  need(isDate(b.start_date) && isDate(b.end_date) && b.end_date >= b.start_date, "Invalid date range");
  need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(b.room_type_id), "Room type not found", 404, "not_found");
  const id = Number(db.prepare("INSERT INTO rate_rules (room_type_id, rate_plan_id, start_date, end_date, dow_mask, amount, priority, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(b.room_type_id, b.rate_plan_id ?? null, b.start_date, b.end_date, int(b.dow_mask ?? 127, "dow_mask", { min: 1, max: 127 }), int(b.amount, "amount"), int(b.priority ?? 0, "priority"), String(b.label ?? "")).lastInsertRowid);
  audit(db, user?.id, "rate_rule.create", "rate_rule", id, b);
  return id;
}

export function addRestriction(db, user, b) {
  need(isDate(b.start_date) && isDate(b.end_date) && b.end_date >= b.start_date, "Invalid date range");
  need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(b.room_type_id), "Room type not found", 404, "not_found");
  const id = Number(db.prepare("INSERT INTO restrictions (room_type_id, rate_plan_id, start_date, end_date, dow_mask, min_los, max_los, cta, ctd, stop_sell) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(b.room_type_id, b.rate_plan_id ?? null, b.start_date, b.end_date, int(b.dow_mask ?? 127, "dow_mask", { min: 1, max: 127 }),
      b.min_los == null ? null : int(b.min_los, "min_los", { min: 1 }), b.max_los == null ? null : int(b.max_los, "max_los", { min: 1 }),
      b.cta ? 1 : 0, b.ctd ? 1 : 0, b.stop_sell ? 1 : 0).lastInsertRowid);
  audit(db, user?.id, "restriction.create", "restriction", id, b);
  return id;
}

export function addRatePlan(db, user, b) {
  need(typeof b.code === "string" && /^[A-Za-z0-9_-]{2,20}$/.test(b.code), "code: 2-20 letters, digits, - or _");
  need(typeof b.name === "string" && b.name.trim(), "name is required");
  const adjustType = b.adjust_type ?? "none";
  need(["none", "percent_bp", "fixed"].includes(adjustType), "adjust_type: none | percent_bp | fixed");
  if (b.derived_from) need(db.prepare("SELECT 1 FROM rate_plans WHERE id = ?").get(b.derived_from), "Parent plan not found", 404, "not_found");
  try {
    const pol = b.cancel_free_hours === undefined && b.deposit_bp === undefined ? null : cleanPolicy(b);
    const id = Number(db.prepare("INSERT INTO rate_plans (code, name, derived_from, adjust_type, adjust_value, refundable, cancel_free_hours, cancel_fee_kind, cancel_fee_value, noshow_fee_kind, noshow_fee_value, deposit_bp, deposit_due_hours) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(b.code, b.name.trim(), b.derived_from ?? null, adjustType, Number.isInteger(b.adjust_value) ? b.adjust_value : 0, b.refundable === false ? 0 : 1,
        pol?.cancel_free_hours ?? null, pol?.cancel_fee_kind ?? "none", pol?.cancel_fee_value ?? 0, pol?.noshow_fee_kind ?? "none", pol?.noshow_fee_value ?? 0, pol?.deposit_bp ?? 0, pol?.deposit_due_hours ?? 24).lastInsertRowid);
    audit(db, user?.id, "rate_plan.create", "rate_plan", id, b);
    return id;
  } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("Rate plan code already exists", 409, "conflict"); throw e; }
}

/** Edit a rate plan. The terms of bookings already made do not change (they were fixed when the booking was made). */
export function updateRatePlan(db, user, id, b) {
  return tx(db, () => {
    const p = db.prepare("SELECT * FROM rate_plans WHERE id = ?").get(id);
    need(p, "Rate plan not found", 404, "not_found");
    const next = { name: b.name === undefined ? p.name : String(b.name).trim(), adjust_type: b.adjust_type ?? p.adjust_type, adjust_value: b.adjust_value === undefined ? p.adjust_value : b.adjust_value, refundable: b.refundable === undefined ? p.refundable : (b.refundable ? 1 : 0) };
    need(next.name, "name is required"); need(["none", "percent_bp", "fixed"].includes(next.adjust_type), "adjust_type: none | percent_bp | fixed"); need(Number.isInteger(next.adjust_value), "adjust_value must be a whole number");
    const policyTouched = ["cancel_free_hours", "cancel_fee_kind", "cancel_fee_value", "noshow_fee_kind", "noshow_fee_value", "deposit_bp", "deposit_due_hours"].some((k) => b[k] !== undefined);
    const pol = policyTouched ? cleanPolicy({ ...p, ...b }) : null;
    db.prepare("UPDATE rate_plans SET name = ?, adjust_type = ?, adjust_value = ?, refundable = ? WHERE id = ?").run(next.name, next.adjust_type, next.adjust_value, next.refundable, id);
    if (pol) db.prepare("UPDATE rate_plans SET cancel_free_hours = ?, cancel_fee_kind = ?, cancel_fee_value = ?, noshow_fee_kind = ?, noshow_fee_value = ?, deposit_bp = ?, deposit_due_hours = ? WHERE id = ?")
      .run(pol.cancel_free_hours, pol.cancel_fee_kind, pol.cancel_fee_value, pol.noshow_fee_kind, pol.noshow_fee_value, pol.deposit_bp, pol.deposit_due_hours, id);
    audit(db, user?.id, "rate_plan.update", "rate_plan", id, { before: { name: p.name, adjust_type: p.adjust_type, adjust_value: p.adjust_value, cancel_free_hours: p.cancel_free_hours, cancel_fee_kind: p.cancel_fee_kind, cancel_fee_value: p.cancel_fee_value, deposit_bp: p.deposit_bp }, after: b });
    return db.prepare("SELECT * FROM rate_plans WHERE id = ?").get(id);
  });
}

export { addDays };

// ---- promo codes ----
export function addPromo(db, user, b) {
  const code = String(b.code ?? "").trim();
  need(/^[A-Za-z0-9_-]{3,24}$/.test(code), "code: 3-24 letters, digits, - or _");
  need(["percent", "fixed_per_night"].includes(b.kind), "kind: percent | fixed_per_night");
  const value = int(b.value, "value", { min: 1, max: b.kind === "percent" ? 10000 : Number.MAX_SAFE_INTEGER }); // percent in basis points, max 100%
  for (const k of ["stay_from", "stay_to"]) if (b[k]) need(isDate(b[k]), `${k} must be a date`);
  if (b.stay_from && b.stay_to) need(b.stay_to >= b.stay_from, "stay_to is before stay_from");
  if (b.room_type_id) need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(b.room_type_id), "Room type not found", 404, "not_found");
  try {
    const id = Number(db.prepare("INSERT INTO promo_codes (code, kind, value, stay_from, stay_to, min_los, max_uses, room_type_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(code, b.kind, value, b.stay_from || null, b.stay_to || null, b.min_los ? int(b.min_los, "min_los", { min: 1 }) : null, b.max_uses ? int(b.max_uses, "max_uses", { min: 1 }) : null, b.room_type_id || null, String(b.note ?? "").slice(0, 200), new Date().toISOString()).lastInsertRowid);
    audit(db, user?.id, "promo.create", "promo_code", id, { code, kind: b.kind, value });
    return id;
  } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("That promo code already exists", 409, "conflict"); throw e; }
}

export const promoUses = (db, code) => db.prepare("SELECT COUNT(*) c FROM reservations WHERE promo_code = ? COLLATE NOCASE AND status NOT IN ('cancelled')").get(code).c;

/** Check a code against a stay and return the discounted nights. Throws a plain-language error when the code cannot be used. */
export function applyPromo(db, code, roomTypeId, checkIn, checkOut, nights) {
  const p = db.prepare("SELECT * FROM promo_codes WHERE code = ? COLLATE NOCASE").get(String(code).trim());
  const fail = (m) => { throw new AppError(m, 400, "promo_invalid"); };
  if (!p || !p.active) fail("That promo code is not valid");
  if (p.room_type_id && p.room_type_id !== roomTypeId) fail("That promo code does not apply to this room type");
  // the whole stay must fall inside the window the code is valid for
  if ((p.stay_from && checkIn < p.stay_from) || (p.stay_to && addDays(checkOut, -1) > p.stay_to)) fail(`That promo code is for stays ${p.stay_from ?? "any time"} to ${p.stay_to ?? "any time"}`);
  if (p.min_los && nights.length < p.min_los) fail(`That promo code needs a stay of at least ${p.min_los} nights`);
  if (p.max_uses && promoUses(db, p.code) >= p.max_uses) fail("That promo code has been used up");
  const adjust = (rate) => Math.max(0, p.kind === "percent" ? Math.round((rate * (10000 - p.value)) / 10000) : rate - p.value);
  return { promo: { code: p.code, kind: p.kind, value: p.value }, nights: nights.map((n) => ({ ...n, list_rate: n.rate, rate: adjust(n.rate) })) };
}
