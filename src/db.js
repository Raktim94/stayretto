// SQLite storage (node:sqlite, no native deps). All money is stored as integer minor units
// (cents/paise) and all rates as basis points, so totals never drift by floating-point error.
import { auditHash } from "./audithash.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { migrate } from "./migrations.js";

export class AppError extends Error {
  constructor(message, status = 400, code = "bad_request", extra = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra; // merged into the JSON error body (for example approval_id)
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','manager','front_desk','housekeeping','restaurant','accountant')),
  pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS room_types (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, base_rate INTEGER NOT NULL CHECK (base_rate >= 0),
  max_adults INTEGER NOT NULL DEFAULT 2, max_children INTEGER NOT NULL DEFAULT 1, description TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, room_type_id INTEGER NOT NULL REFERENCES room_types(id),
  floor TEXT NOT NULL DEFAULT '', hk_status TEXT NOT NULL DEFAULT 'clean' CHECK (hk_status IN ('clean','dirty','inspected')),
  ooo_from TEXT, ooo_to TEXT, ooo_reason TEXT);
CREATE TABLE IF NOT EXISTS guests (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  id_type TEXT NOT NULL DEFAULT '', id_number TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, guest_id INTEGER NOT NULL REFERENCES guests(id),
  room_type_id INTEGER NOT NULL REFERENCES room_types(id), room_id INTEGER REFERENCES rooms(id),
  check_in TEXT NOT NULL, check_out TEXT NOT NULL, adults INTEGER NOT NULL DEFAULT 1, children INTEGER NOT NULL DEFAULT 0,
  rate_per_night INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','checked_in','checked_out','cancelled','no_show')),
  source TEXT NOT NULL DEFAULT 'direct', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  CHECK (check_out > check_in));
CREATE INDEX IF NOT EXISTS idx_res_dates ON reservations(room_type_id, check_in, check_out);
CREATE TABLE IF NOT EXISTS folios (
  id INTEGER PRIMARY KEY, reservation_id INTEGER REFERENCES reservations(id), guest_id INTEGER REFERENCES guests(id),
  label TEXT NOT NULL DEFAULT 'Main', status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  invoice_no TEXT UNIQUE, closed_at TEXT);
CREATE TABLE IF NOT EXISTS folio_lines (
  id INTEGER PRIMARY KEY, folio_id INTEGER NOT NULL REFERENCES folios(id),
  kind TEXT NOT NULL CHECK (kind IN ('charge','payment')), business_date TEXT NOT NULL,
  dept TEXT NOT NULL, description TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 1,
  amount INTEGER NOT NULL, tax INTEGER NOT NULL DEFAULT 0, tax_rate_bp INTEGER NOT NULL DEFAULT 0,
  method TEXT, reverses_id INTEGER UNIQUE REFERENCES folio_lines(id), ref TEXT UNIQUE,
  posted_by INTEGER, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_lines_folio ON folio_lines(folio_id);
CREATE INDEX IF NOT EXISTS idx_lines_date ON folio_lines(business_date);
CREATE TRIGGER IF NOT EXISTS trg_closed_folio_no_post BEFORE INSERT ON folio_lines
  WHEN (SELECT status FROM folios WHERE id = NEW.folio_id) = 'closed'
  BEGIN SELECT RAISE(ABORT, 'folio is closed'); END;
CREATE TRIGGER IF NOT EXISTS trg_lines_immutable_upd BEFORE UPDATE ON folio_lines BEGIN SELECT RAISE(ABORT, 'folio lines are immutable; post a reversal'); END;
CREATE TRIGGER IF NOT EXISTS trg_lines_immutable_del BEFORE DELETE ON folio_lines BEGIN SELECT RAISE(ABORT, 'folio lines are immutable; post a reversal'); END;
CREATE TABLE IF NOT EXISTS tax_rules (
  id INTEGER PRIMARY KEY, dept TEXT NOT NULL, name TEXT NOT NULL, min_unit INTEGER NOT NULL DEFAULT 0,
  max_unit INTEGER, rate_bp INTEGER NOT NULL CHECK (rate_bp >= 0));
CREATE TABLE IF NOT EXISTS night_audits (
  id INTEGER PRIMARY KEY, business_date TEXT UNIQUE NOT NULL, closed_at TEXT NOT NULL, closed_by INTEGER,
  rooms_posted INTEGER NOT NULL, room_revenue INTEGER NOT NULL, no_shows_pending INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY, category TEXT NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL CHECK (price >= 0),
  dept TEXT NOT NULL DEFAULT 'restaurant', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS dining_tables (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, seats INTEGER NOT NULL DEFAULT 2);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, table_id INTEGER REFERENCES dining_tables(id), status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','paid','void')), covers INTEGER NOT NULL DEFAULT 1, business_date TEXT NOT NULL,
  folio_id INTEGER REFERENCES folios(id), tender TEXT, created_by INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), menu_item_id INTEGER REFERENCES menu_items(id),
  name TEXT NOT NULL, qty INTEGER NOT NULL CHECK (qty > 0), unit_price INTEGER NOT NULL, dept TEXT NOT NULL DEFAULT 'restaurant',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','sent','served','void')), note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, department TEXT NOT NULL, job_title TEXT NOT NULL DEFAULT '',
  pay_type TEXT NOT NULL CHECK (pay_type IN ('monthly','hourly')), base_amount INTEGER NOT NULL CHECK (base_amount >= 0),
  ot_multiplier_bp INTEGER NOT NULL DEFAULT 15000, active INTEGER NOT NULL DEFAULT 1, join_date TEXT, phone TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS pay_components (
  id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('earning','deduction')), calc TEXT NOT NULL CHECK (calc IN ('fixed','percent_of_base')), value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), business_date TEXT NOT NULL,
  clock_in TEXT NOT NULL, clock_out TEXT, note TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_att_emp ON attendance(employee_id, business_date);
CREATE TABLE IF NOT EXISTS leaves (
  id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), date TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('paid','unpaid')), UNIQUE (employee_id, date));
CREATE TABLE IF NOT EXISTS payroll_runs (
  id INTEGER PRIMARY KEY, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','finalized')), created_at TEXT NOT NULL, finalized_at TEXT);
CREATE TABLE IF NOT EXISTS payslips (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES payroll_runs(id), employee_id INTEGER NOT NULL REFERENCES employees(id),
  regular_hours REAL NOT NULL, overtime_hours REAL NOT NULL, base_pay INTEGER NOT NULL, overtime_pay INTEGER NOT NULL,
  earnings INTEGER NOT NULL, deductions INTEGER NOT NULL, gross INTEGER NOT NULL, net INTEGER NOT NULL, detail TEXT NOT NULL,
  UNIQUE (run_id, employee_id));
CREATE TRIGGER IF NOT EXISTS trg_payslip_final_upd BEFORE UPDATE ON payslips
  WHEN (SELECT status FROM payroll_runs WHERE id = OLD.run_id) = 'finalized' BEGIN SELECT RAISE(ABORT, 'payroll run is finalized'); END;
CREATE TRIGGER IF NOT EXISTS trg_payslip_final_del BEFORE DELETE ON payslips
  WHEN (SELECT status FROM payroll_runs WHERE id = OLD.run_id) = 'finalized' BEGIN SELECT RAISE(ABORT, 'payroll run is finalized'); END;
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, ts TEXT NOT NULL, user_id INTEGER, action TEXT NOT NULL, entity TEXT NOT NULL,
  entity_id TEXT, detail TEXT NOT NULL DEFAULT '');
`;

const DEFAULTS = {
  hotel_name: "My Hotel",
  currency: "USD",
  business_date: new Date().toISOString().slice(0, 10),
  ot_daily_threshold_hours: "8",
  payroll_working_days: "26",
  room_charge_limit: "0", // 0 = no limit on restaurant room charges
  invoice_prefix: "INV-",
  invoice_counter: "0",
  credit_note_prefix: "CN-",
  credit_note_counter: "0",
  reservation_counter: "0",
  hotel_address: "",
  hotel_phone: "",
  hotel_email: "",
  hotel_tax_id: "", // GSTIN, VAT number, EIN ...
  tax_id_label: "Tax ID",
  home_state: "", // place of supply: tax components switch to the inter-state set when the guest's state differs
  invoice_footer: "",
  service_charge_bp: "0", // optional, never applied by default
  discount_limit_bp: "1000", // front desk may discount up to this share of a folio; managers have no limit
  online_booking_enabled: "0",
  messages_enabled: "1",
  message_webhook_url: "",
  message_webhook_secret: "",
  channel_webhook_url: "",
  channel_inbound_secret: "",
  payment_webhook_secret: "",
  payroll_pack: "",
  payroll_region: "",
  payroll_pack_ack: "0",
  public_base_url: "",
  require_shift: "0",
  group_counter: "0",
  checkout_time: "12:00",
};

const depth = new WeakMap();

export function openDb(path = ":memory:") {
  if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;"); // the wait must be set first: opening the same file from several processes at once would otherwise fail at once with "database is locked"
  db.exec(SCHEMA);
  migrate(db);
  const ins = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
  for (const [k, v] of Object.entries(DEFAULTS)) ins.run(k, v);
  return db;
}

/** Run fn inside one atomic write transaction. Nested calls join the outer transaction. */
export function tx(db, fn) {
  const d = depth.get(db) ?? 0;
  if (d > 0) return fn();
  db.exec("BEGIN IMMEDIATE");
  depth.set(db, 1);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    depth.set(db, 0);
  }
}

export const getSetting = (db, key) => db.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value;
export const setSetting = (db, key, value) =>
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
export const businessDate = (db) => getSetting(db, "business_date");

export function audit(db, userId, action, entity, entityId, detail = "") {
  const row = { ts: new Date().toISOString(), user_id: userId ?? null, action, entity, entity_id: entityId == null ? null : String(entityId), detail: typeof detail === "string" ? detail : JSON.stringify(detail) };
  const prev = db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").get()?.hash ?? "";
  db.prepare("INSERT INTO audit_log (ts, user_id, action, entity, entity_id, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(row.ts, row.user_id, row.action, row.entity, row.entity_id, row.detail, prev, auditHash(prev, row));
}

/** Recompute the chain. Returns { ok, rows, head, broken_at } where broken_at is the first row that does not match. */
export function verifyAuditChain(db) {
  let prev = "", n = 0;
  for (const r of db.prepare("SELECT * FROM audit_log ORDER BY id").iterate()) {
    n++;
    if (r.prev_hash !== prev || r.hash !== auditHash(prev, r)) return { ok: false, rows: n, head: prev, broken_at: r.id };
    prev = r.hash;
  }
  return { ok: true, rows: n, head: prev, broken_at: null };
}

export function nextCounter(db, key) {
  const n = Number(getSetting(db, key)) + 1;
  setSetting(db, key, n);
  return n;
}

// ---- date helpers (YYYY-MM-DD, UTC arithmetic so DST never shifts a night) ----
export const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
export const addDays = (s, n) => new Date(Date.parse(s + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
export const nightsBetween = (from, to) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
export function* eachNight(from, to) {
  for (let d = from; d < to; d = addDays(d, 1)) yield d;
}

export function need(cond, message, status = 400, code = "bad_request") {
  if (!cond) throw new AppError(message, status, code);
}
export const int = (v, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  need(Number.isInteger(n) && n >= min && n <= max, `${name} must be a whole number between ${min} and ${max}`);
  return n;
};
