// JSON API. Each route declares the permission it needs; roles map to permissions in auth.js.
import { AppError, addDays, audit, businessDate, getSetting, int, isDate, need, setSetting, tx } from "./db.js";
import { queuePreArrival, queueTemplate } from "./messages.js";
import { requireShiftIfEnabled } from "./finance.js";
import { createRoom } from "./floorplan.js";
import { queueAvailabilityUpdate, queueRateUpdate } from "./channels.js";
import { can, createUser, hashPasswordAsync, login, logout, ROLES } from "./auth.js";
import { cancelBooking, createBooking as createMultiBooking } from "./booking.js";
import { availability, cancelReservation, checkIn, confirmHold, checkOut, createReservation, getReservation, roomBoard, setHousekeeping, setOutOfOrder } from "./stays.js";
import { closeFolioIfSettled, createFolio, folioDetail, postCharge, postPayment, reverseLine, runNightAudit } from "./billing.js";
import { addItem, billOrder, openOrder, orderDetail, sendToKitchen, voidItem, voidOrder } from "./restaurant.js";
import { addLeave, clockIn, clockOut, createOrRecalcRun, finalizeRun, runDetail } from "./payroll.js";
import { summary } from "./reports.js";
import { verifyAuditChain } from "./db.js";
import { checkInFull, checkInPrep, checkOutFull, checkOutPrep } from "./frontdesk.js";
import { cleanPolicy } from "./policy.js";
import { canSelfApprove, onApproved, requestApproval } from "./approvals.js";
import { auditPack, auditPackHtml } from "./auditpack.js";
import { applyTimezone, closeBusinessDay, hotelZone, preAuditChecklist, reopenLastAudit } from "./nightaudit.js";
import { currencyDigits } from "./docs.js";
import { parseCurrencyRates } from "./public.js";
import { checkUrlSyntax } from "./safefetch.js";

const TEXT_KEYS = ["hotel_name", "currency", "invoice_prefix", "credit_note_prefix", "hotel_address", "hotel_phone", "hotel_email", "hotel_tax_id", "tax_id_label", "home_state", "invoice_footer",
  "message_webhook_url", "message_webhook_secret", "channel_webhook_url", "channel_inbound_secret", "payment_webhook_secret", "payroll_pack", "payroll_region", "public_base_url", "turnstile_site_key", "turnstile_secret", "timezone", "auto_audit_time", "checkin_time", "default_policy", "security_alert_email", "auto_assign_time", "checkout_time", "embed_origins", "display_currency_rates"];
const INT_KEYS = ["ot_daily_threshold_hours", "payroll_working_days", "refund_approval_limit", "pii_retention_days", "room_charge_limit", "online_hold_minutes", "service_charge_bp", "discount_limit_bp"];
const FLAG_KEYS = ["online_booking_enabled", "messages_enabled", "payroll_pack_ack", "require_shift", "auto_audit_enabled", "require_approval_rate_override", "require_id_at_checkin", "auto_assign_enabled", "require_approval_bulk_edit"];
const SETTING_KEYS = [...TEXT_KEYS, ...INT_KEYS, ...FLAG_KEYS];
const str = (v, n, max = 200) => { need(typeof v === "string" && v.trim() && v.length <= max, `${n} is required`); return v.trim(); };

export const routes = [];
export const r = (method, path, perm, handler) => routes.push({ method, path, perm, handler, re: new RegExp("^" + path.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$") });

// --- session ---
r("POST", "/api/login", null, ({ db, body, ip, headers }) => login(db, body.username, body.password, ip, body.otp, headers?.["user-agent"]));
r("POST", "/api/logout", "any", ({ db, token }) => (logout(db, token), { ok: true }));
r("GET", "/api/me", "any", ({ db, user }) => ({ user, hotel_name: getSetting(db, "hotel_name"), currency: getSetting(db, "currency"), currency_digits: currencyDigits(getSetting(db, "currency")), business_date: businessDate(db),
  online_booking_enabled: getSetting(db, "online_booking_enabled") === "1", payroll_pack: getSetting(db, "payroll_pack"), require_shift: getSetting(db, "require_shift") === "1" }));

// --- settings & setup ---
r("GET", "/api/settings", "setup", ({ db }) => Object.fromEntries(SETTING_KEYS.map((k) => [k, getSetting(db, k)]).concat([["business_date", businessDate(db)]])));
r("PUT", "/api/settings", "setup", ({ db, user, body }) => tx(db, () => {
  for (const [k, v] of Object.entries(body)) {
    need(SETTING_KEYS.includes(k), `Unknown setting ${k}`);
    if (INT_KEYS.includes(k)) int(v, k);
    else if (FLAG_KEYS.includes(k)) need(v === 0 || v === 1 || v === "0" || v === "1" || typeof v === "boolean", `${k} must be 0 or 1`);
    else { need(typeof v === "string" && v.length <= 500, `${k} must be text`); if (v && /_webhook_url$/.test(k)) checkUrlSyntax(v, k); }
    if (k === "timezone") { need(typeof v === "string", "timezone must be text"); applyTimezone(db, user, v); continue; }
    if (k === "embed_origins") {
      const list = String(v ?? "").split(/[\s,]+/).filter(Boolean);
      need(list.length <= 5 && list.every((o) => /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(o)), "Embed origins: up to 5 sites, each like https://www.example.com (https only, no paths, no wildcards)");
    }
    if (k === "display_currency_rates") { parseCurrencyRates(v); if (String(v).trim() !== String(getSetting(db, k) ?? "").trim()) setSetting(db, "display_currency_rates_at", businessDate(db)); }
    if (k === "default_policy") { try { cleanPolicy(v ? JSON.parse(v) : {}); } catch (e) { throw new AppError(e.message || "default_policy must be JSON", 400); } }
    if (k === "checkin_time") need(/^([01]\d|2[0-3]):[0-5]\d$/.test(v), "checkin_time must look like 14:00");
    if (k === "checkout_time") need(/^([01]\d|2[0-3]):[0-5]\d$/.test(v), "checkout_time must look like 12:00");
    if (k === "auto_audit_time") need(v === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(v), "auto_audit_time must look like 02:00");
    const before = getSetting(db, k), after = typeof v === "boolean" ? (v ? 1 : 0) : v;
    setSetting(db, k, after);
    const secret = /secret|token|key$/.test(k); // never write credentials into the audit log
    audit(db, user.id, "settings.update", "setting", k, secret ? { changed: String(before ?? "") !== String(after) } : { from: before ?? null, to: String(after) });
  }
  return { ok: true };
}));
r("POST", "/api/users", "*", async ({ db, user, body }) => { const id = createUser(db, body, typeof body.password === "string" && body.password.length >= 10 ? await hashPasswordAsync(body.password) : undefined); audit(db, user.id, "user.create", "user", id, body.role); return { id }; });
r("GET", "/api/users", "*", ({ db }) => ({ roles: ROLES, users: db.prepare("SELECT u.id, u.username, u.name, u.role, u.role_id, r.name role_name, u.active FROM users u LEFT JOIN roles r ON r.id = u.role_id ORDER BY u.id").all(), custom_roles: db.prepare("SELECT id, name FROM roles ORDER BY name").all() }));
r("POST", "/api/room-types", "setup", ({ db, user, body }) => {
  const id = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children, description) VALUES (?, ?, ?, ?, ?)")
    .run(str(body.name, "name"), int(body.base_rate, "base_rate"), int(body.max_adults ?? 2, "max_adults", { min: 1 }), int(body.max_children ?? 1, "max_children"), body.description ?? "").lastInsertRowid);
  audit(db, user.id, "room_type.create", "room_type", id); return { id };
});
r("GET", "/api/room-types", "rooms.read", ({ db }) => db.prepare("SELECT * FROM room_types ORDER BY base_rate").all());
r("POST", "/api/rooms", "setup", ({ db, user, body }) => createRoom(db, user, { room_type_id: body.room_type_id, number: body.number, floor: body.floor, floor_id: body.floor_id, x: body.x, y: body.y, w: body.w, h: body.h, notes: body.notes }));
function createTaxRule(db, user, body) {
  const comps = (v, name) => {
    if (v == null) return null;
    need(Array.isArray(v) && v.length && v.every((c) => typeof c.name === "string" && Number.isInteger(c.share_bp) && c.share_bp > 0) && v.reduce((a, c) => a + c.share_bp, 0) === 10000, `${name} must be a list of { name, share_bp } whose shares add up to 10000`);
    return JSON.stringify(v.map((c) => ({ name: c.name.slice(0, 20), share_bp: c.share_bp })));
  };
  const id = Number(db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp, components, components_inter, code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(str(body.dept, "dept", 40), str(body.name, "name"), int(body.min_unit ?? 0, "min_unit"), body.max_unit == null ? null : int(body.max_unit, "max_unit"), int(body.rate_bp, "rate_bp", { max: 10000 }),
      comps(body.components, "components"), comps(body.components_inter, "components_inter"), String(body.code ?? "").slice(0, 20)).lastInsertRowid);
  audit(db, user.id, "tax_rule.create", "tax_rule", id, body); return { id };
}
r("POST", "/api/tax-rules", "setup", ({ db, user, body }) => {
  if (!canSelfApprove(user)) requestApproval(db, user, "tax_rule.create", `Add tax rule ${body.name} (${body.dept}, ${(body.rate_bp ?? 0) / 100}%)`, body);
  return createTaxRule(db, user, body);
});
r("GET", "/api/tax-rules", "folio.read", ({ db }) => db.prepare("SELECT * FROM tax_rules WHERE deleted_at IS NULL ORDER BY dept, min_unit").all());
function deleteTaxRule(db, user, id) {
  const rule = db.prepare("SELECT * FROM tax_rules WHERE id = ? AND deleted_at IS NULL").get(id);
  need(rule, "Tax rule not found", 404, "not_found");
  db.prepare("UPDATE tax_rules SET deleted_at = ? WHERE id = ?").run(new Date().toISOString(), rule.id); // kept for history; no longer applied
  audit(db, user.id, "tax_rule.delete", "tax_rule", rule.id, rule); return { ok: true };
}
r("DELETE", "/api/tax-rules/:id", "setup", ({ db, user, params }) => {
  const rule = db.prepare("SELECT * FROM tax_rules WHERE id = ? AND deleted_at IS NULL").get(params.id);
  need(rule, "Tax rule not found", 404, "not_found");
  if (!canSelfApprove(user)) requestApproval(db, user, "tax_rule.delete", `Delete tax rule ${rule.name} (${rule.dept}, ${rule.rate_bp / 100}%)`, { id: rule.id });
  return deleteTaxRule(db, user, rule.id);
});
r("GET", "/api/audit-log/verify", "audit", ({ db }) => verifyAuditChain(db));

// --- rooms / housekeeping ---
r("GET", "/api/rooms", "rooms.read", ({ db }) => roomBoard(db));
r("POST", "/api/rooms/:id/housekeeping", "hk", ({ db, user, params, body }) => (setHousekeeping(db, user, Number(params.id), body.status), { ok: true }));
r("POST", "/api/rooms/:id/out-of-order", "rooms", ({ db, user, params, body }) => (setOutOfOrder(db, user, Number(params.id), body), { ok: true }));
r("GET", "/api/availability", "stays.read", ({ db, query }) => availability(db, query.from, query.to));

// --- reservations ---
r("GET", "/api/reservations", "stays.read", ({ db, query }) => {
  const where = [], args = [];
  if (query.status) { where.push("r.status = ?"); args.push(query.status); }
  if (query.source) { where.push("r.source = ?"); args.push(query.source); }
  if (query.date) { where.push("r.check_in <= ? AND r.check_out > ?"); args.push(query.date, query.date); }
  if (query.arrive_from) { need(isDate(query.arrive_from), "arrive_from must be a date"); where.push("r.check_in >= ?"); args.push(query.arrive_from); }
  if (query.arrive_to) { need(isDate(query.arrive_to), "arrive_to must be a date"); where.push("r.check_in <= ?"); args.push(query.arrive_to); }
  if (query.unconfirmed === "1") where.push("r.hold_expires_at IS NOT NULL");
  if (query.q) { where.push("(g.name LIKE ? OR r.code LIKE ?)"); args.push(`%${query.q}%`, `%${query.q}%`); }
  const from = `FROM reservations r JOIN guests g ON g.id = r.guest_id JOIN room_types t ON t.id = r.room_type_id LEFT JOIN rooms rm ON rm.id = r.room_id ${where.length ? "WHERE " + where.join(" AND ") : ""}`;
  const cols = "r.id, r.code, r.status, r.check_in, r.check_out, r.rate_per_night, r.source, r.hold_expires_at, r.booking_ref, g.name guest_name, t.name room_type, rm.number room_number";
  if (query.per === undefined) return db.prepare(`SELECT ${cols} ${from} ORDER BY r.check_in DESC, r.id DESC LIMIT 200`).all(...args); // original shape: a plain list
  // paged shape: { items, total, page, per, pages }
  const per = Math.min(Math.max(int(query.per, "per", { min: 1 }), 1), 200), page = Math.max(int(query.page ?? 1, "page", { min: 1 }), 1);
  const total = db.prepare(`SELECT COUNT(*) c ${from}`).get(...args).c;
  const items = db.prepare(`SELECT ${cols} ${from} ORDER BY r.check_in DESC, r.id DESC LIMIT ? OFFSET ?`).all(...args, per, (page - 1) * per);
  return { items, total, page, per, pages: Math.max(1, Math.ceil(total / per)) };
});
function createBooking(db, user, body) {
  const res = createReservation(db, user, { ...body, override_restrictions: !!body.override_restrictions && can(user, "folio.reverse"), source: body.source ?? "direct" });
  queueTemplate(db, res.id, "booking_confirmation");
  return res;
}
r("POST", "/api/reservations", "stays", ({ db, user, body }) => {
  if (body.rate_per_night != null && getSetting(db, "require_approval_rate_override") === "1" && !canSelfApprove(user))
    requestApproval(db, user, "reservation.create", `Booking for ${String(body.guest_name ?? "guest").slice(0, 60)} ${body.check_in} to ${body.check_out} at a fixed rate of ${body.rate_per_night} per night`, body);
  return createBooking(db, user, body);
});
r("GET", "/api/reservations/:id", "stays.read", ({ db, params }) => getReservation(db, Number(params.id)));
r("GET", "/api/reservations/:id/checkin-prep", "stays", ({ db, user, params }) => checkInPrep(db, user, Number(params.id)));
r("GET", "/api/reservations/:id/checkout-prep", "stays", ({ db, params }) => checkOutPrep(db, Number(params.id)));
r("POST", "/api/reservations/:id/check-in", "stays", ({ db, user, params, body }) => checkInFull(db, user, Number(params.id), body));
r("POST", "/api/reservations/:id/check-out", "stays", ({ db, user, params, body }) => {
  const res = checkOutFull(db, user, Number(params.id), body);
  queueTemplate(db, res.id, "thank_you");
  return res;
});
r("POST", "/api/reservations/:id/confirm", "stays", ({ db, user, params }) => confirmHold(db, user, Number(params.id)));
r("POST", "/api/bookings", "stays", ({ db, user, body }) => {
  // the desk's multi-room booking never takes a hand-set rate (that needs the single-booking route and its approval rule)
  need(body.rate_per_night == null && !(body.rooms ?? []).some((x) => x?.rate_per_night != null), "Fixed rates are not available for multi-room bookings; book such rooms one by one");
  const out = createMultiBooking(db, user, { ...body, override_restrictions: !!body.override_restrictions && can(user, "folio.reverse"), source: body.source ?? "direct" });
  for (const x of out.reservations) queueTemplate(db, x.id, "booking_confirmation");
  return out;
});
r("POST", "/api/bookings/:ref/cancel", "stays", ({ db, user, params, body }) => cancelBooking(db, user, params.ref, { ids: Array.isArray(body.reservation_ids) ? body.reservation_ids.map(Number) : undefined, fee: body.fee, reason: String(body.reason ?? "").slice(0, 200) }));
r("POST", "/api/reservations/:id/cancel", "stays", ({ db, user, params, body }) => cancelReservation(db, user, Number(params.id), body));
r("POST", "/api/reservations/:id/folios", "folio", ({ db, user, params, body }) => {
  const res = getReservation(db, Number(params.id));
  const id = createFolio(db, { reservation_id: res.id, guest_id: res.guest_id, label: str(body.label ?? "Split", "label", 60) });
  audit(db, user.id, "folio.create", "folio", id); return { id };
});

// --- folios ---
r("GET", "/api/folios/:id", "folio.read", ({ db, params }) => folioDetail(db, Number(params.id)));
r("POST", "/api/folios/:id/charges", "folio", ({ db, user, params, body }) => ({ line_id: postCharge(db, user, { ...body, folio_id: Number(params.id), ref: null }) }));
r("POST", "/api/folios/:id/payments", "folio", ({ db, user, params, body }) => {
  if (body.method === "cash") requireShiftIfEnabled(db, user);
  return { line_id: postPayment(db, user, { ...body, folio_id: Number(params.id), ref: null }) };
});
r("POST", "/api/folio-lines/:id/reverse", "folio.reverse", ({ db, user, params, body }) => {
  const line = db.prepare("SELECT amount, tax, kind FROM folio_lines WHERE id = ?").get(Number(params.id));
  const limit = Number(getSetting(db, "refund_approval_limit") ?? 0);
  if (line && limit > 0 && !canSelfApprove(user) && Math.abs(line.amount + line.tax) > limit) requestApproval(db, user, "folio.reverse", `Reverse ${line.kind} of ${Math.abs(line.amount + line.tax)} (line ${params.id}): ${String(body.reason ?? "").slice(0, 80)}`, { line_id: Number(params.id), reason: body.reason });
  return { line_id: reverseLine(db, user, Number(params.id), body.reason) };
});
r("POST", "/api/folios/:id/close", "folio", ({ db, params }) => ({ invoice_no: closeFolioIfSettled(db, Number(params.id)) }));
r("POST", "/api/night-audit", "night_audit", ({ db, user }) => closeBusinessDay(db, user));
r("GET", "/api/night-audit/checklist", "night_audit", ({ db }) => ({ ...preAuditChecklist(db), auto: { enabled: getSetting(db, "auto_audit_enabled") === "1", time: getSetting(db, "auto_audit_time") || "02:00", timezone: hotelZone(db), last_error: getSetting(db, "auto_audit_last_error") || null } }));
r("GET", "/api/night-audit/pack", "night_audit", ({ db, query }) => auditPack(db, query.date || undefined));
r("GET", "/api/documents/audit-pack", "night_audit", ({ db, query }) => ({ __html: auditPackHtml(db, query.date || undefined) }));
r("POST", "/api/night-audit/reopen", "*", ({ db, user, body }) => reopenLastAudit(db, user, body.reason));
// --- restaurant ---
r("GET", "/api/menu", "restaurant.read", ({ db }) => ({
  items: db.prepare("SELECT * FROM menu_items WHERE active = 1 ORDER BY category, name").all(),
  tables: db.prepare("SELECT t.*, (SELECT id FROM orders o WHERE o.table_id = t.id AND o.status = 'open') open_order_id FROM dining_tables t ORDER BY t.name").all() }));
r("POST", "/api/menu", "restaurant", ({ db, user, body }) => {
  const id = Number(db.prepare("INSERT INTO menu_items (category, name, price, dept) VALUES (?, ?, ?, ?)").run(str(body.category, "category", 60), str(body.name, "name"), int(body.price, "price"), body.dept ?? "restaurant").lastInsertRowid);
  audit(db, user.id, "menu.create", "menu_item", id); return { id };
});
r("POST", "/api/tables", "restaurant", ({ db, body }) => ({ id: Number(db.prepare("INSERT INTO dining_tables (name, seats) VALUES (?, ?)").run(str(body.name, "name", 30), int(body.seats ?? 2, "seats", { min: 1 })).lastInsertRowid) }));
r("GET", "/api/orders", "restaurant.read", ({ db, query }) => db.prepare(
  `SELECT o.id, o.status, o.covers, o.tender, t.name table_name FROM orders o LEFT JOIN dining_tables t ON t.id = o.table_id
   WHERE o.status = ? ORDER BY o.id DESC LIMIT 100`).all(query.status ?? "open"));
r("POST", "/api/orders", "restaurant", ({ db, user, body }) => ({ id: openOrder(db, user, body) }));
r("GET", "/api/orders/:id", "restaurant.read", ({ db, params }) => orderDetail(db, Number(params.id)));
r("POST", "/api/orders/:id/items", "restaurant", ({ db, user, params, body }) => ({ id: addItem(db, user, Number(params.id), body) }));
r("POST", "/api/orders/:id/items/:item/void", "restaurant", ({ db, user, params, body }) => (voidItem(db, user, Number(params.id), Number(params.item), body.reason), { ok: true }));
r("POST", "/api/orders/:id/kitchen", "restaurant", ({ db, user, params }) => sendToKitchen(db, user, Number(params.id)));
r("POST", "/api/orders/:id/bill", "restaurant", ({ db, user, params, body }) => billOrder(db, user, Number(params.id), body));
r("POST", "/api/orders/:id/void", "restaurant", ({ db, user, params, body }) => (voidOrder(db, user, Number(params.id), body.reason), { ok: true }));

// --- staff & payroll ---
r("GET", "/api/employees", "payroll.read", ({ db }) => db.prepare("SELECT * FROM employees ORDER BY name").all().map((e) => ({
  ...e, components: db.prepare("SELECT * FROM pay_components WHERE employee_id = ?").all(e.id),
  on_shift: !!db.prepare("SELECT 1 FROM attendance WHERE employee_id = ? AND clock_out IS NULL").get(e.id) })));
r("POST", "/api/employees", "payroll", ({ db, user, body }) => {
  need(["monthly", "hourly"].includes(body.pay_type), "pay_type must be monthly or hourly");
  const id = Number(db.prepare("INSERT INTO employees (name, department, job_title, pay_type, base_amount, ot_multiplier_bp, join_date, phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(str(body.name, "name"), str(body.department, "department", 60), body.job_title ?? "", body.pay_type, int(body.base_amount, "base_amount"), int(body.ot_multiplier_bp ?? 15000, "ot_multiplier_bp"), body.join_date ?? null, body.phone ?? "").lastInsertRowid);
  audit(db, user.id, "employee.create", "employee", id); return { id };
});
r("POST", "/api/employees/:id/components", "payroll", ({ db, user, params, body }) => {
  need(["earning", "deduction"].includes(body.type) && ["fixed", "percent_of_base"].includes(body.calc), "type: earning|deduction, calc: fixed|percent_of_base");
  const id = Number(db.prepare("INSERT INTO pay_components (employee_id, name, type, calc, value) VALUES (?, ?, ?, ?, ?)").run(Number(params.id), str(body.name, "name", 60), body.type, body.calc, int(body.value, "value")).lastInsertRowid);
  audit(db, user.id, "pay_component.create", "employee", params.id, body); return { id };
});
r("POST", "/api/employees/:id/clock-in", "attendance.self", ({ db, user, params, body }) => ({ id: clockIn(db, user, Number(params.id), can(user, "attendance") ? body.at : undefined) }));
r("POST", "/api/employees/:id/clock-out", "attendance.self", ({ db, user, params, body }) => clockOut(db, user, Number(params.id), can(user, "attendance") ? body.at : undefined));
r("POST", "/api/employees/:id/leave", "payroll", ({ db, user, params, body }) => (addLeave(db, user, Number(params.id), body.date, body.type), { ok: true }));
r("GET", "/api/payroll-runs", "payroll.read", ({ db }) => db.prepare("SELECT * FROM payroll_runs ORDER BY id DESC").all());
r("POST", "/api/payroll-runs", "payroll", ({ db, user, body }) => createOrRecalcRun(db, user, body));
r("GET", "/api/payroll-runs/:id", "payroll.read", ({ db, params }) => runDetail(db, Number(params.id)));
r("POST", "/api/payroll-runs/:id/recalculate", "payroll", ({ db, user, params }) => {
  const run = runDetail(db, Number(params.id));
  return createOrRecalcRun(db, user, { period_start: run.period_start, period_end: run.period_end, run_id: run.id });
});
r("POST", "/api/payroll-runs/:id/finalize", "payroll", ({ db, user, params }) => finalizeRun(db, user, Number(params.id)));

// --- reports & audit ---
r("GET", "/api/reports/summary", "reports", ({ db, query }) => summary(db, query.from, query.to));
r("GET", "/api/audit-log", "audit", ({ db, query }) => db.prepare(
  "SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?").all(Math.min(Number(query.limit) || 100, 500)));

const RATE_ROUTES = /^\/api\/(rate-rules|restrictions|rates\/bulk|los-tiers|room-types)(\/|$)/;
export function dispatch(ctx, method, pathname) {
  let pathMatched = false;
  for (const route of routes) {
    const m = route.re.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    if (route.perm !== null) {
      if (!ctx.user) throw new AppError("Sign in required", 401, "unauthorized");
      if (ctx.user.must_change_password && !["/api/me", "/api/logout", "/api/me/password"].includes(pathname)) throw new AppError("You must set a new password first", 403, "password_change_required");
      if (route.perm !== "any" && !can(ctx.user, route.perm)) throw new AppError("Your role cannot do this", 403, "forbidden");
    }
    const out = route.handler({ ...ctx, params: m.groups ?? {} });
    // a change to rates or restrictions tells the channel endpoint (when one is configured)
    const after = () => { if (method !== "GET" && RATE_ROUTES.test(pathname)) queueRateUpdate(ctx.db); };
    if (out && typeof out.then === "function") return out.then((r) => { after(); return r; });
    after();
    return out;
  }
  throw pathMatched ? new AppError("Method not allowed", 405, "method_not_allowed") : new AppError("Not found", 404, "not_found");
}

// What happens when a request is approved. The action is done in the requester's name where that is what the books should show,
// and in the approver's name where the approver's authority is what lets it through (discounts, reversals).
onApproved("tax_rule.create", (db, requester, approver, p) => createTaxRule(db, requester, p));
onApproved("tax_rule.delete", (db, requester, approver, p) => deleteTaxRule(db, approver, p.id));
onApproved("reservation.create", (db, requester, approver, p) => createBooking(db, requester, { ...p, override_restrictions: false }));
onApproved("folio.reverse", (db, requester, approver, p) => ({ line_id: reverseLine(db, approver, p.line_id, p.reason) }));
