// Schema migrations. Version 1 is the baseline schema in db.js (created with IF NOT EXISTS).
// Each later entry runs once, in order, inside a transaction, and records PRAGMA user_version.
// Never edit a released migration; add a new one.

import { auditHash } from "./audithash.js";

const addCols = (table, cols) => cols.map(([n, def]) => `ALTER TABLE ${table} ADD COLUMN ${n} ${def};`).join("\n");

const V2 = `
${addCols("guests", [
  ["nationality", "TEXT NOT NULL DEFAULT ''"], ["state", "TEXT NOT NULL DEFAULT ''"], ["tax_id", "TEXT NOT NULL DEFAULT ''"],
  ["company", "TEXT NOT NULL DEFAULT ''"], ["date_of_birth", "TEXT NOT NULL DEFAULT ''"], ["gender", "TEXT NOT NULL DEFAULT ''"],
  ["passport_no", "TEXT NOT NULL DEFAULT ''"], ["passport_issue_place", "TEXT NOT NULL DEFAULT ''"], ["passport_issue_date", "TEXT NOT NULL DEFAULT ''"],
  ["passport_expiry", "TEXT NOT NULL DEFAULT ''"], ["visa_no", "TEXT NOT NULL DEFAULT ''"], ["visa_type", "TEXT NOT NULL DEFAULT ''"],
  ["visa_expiry", "TEXT NOT NULL DEFAULT ''"], ["arrived_from", "TEXT NOT NULL DEFAULT ''"], ["next_destination", "TEXT NOT NULL DEFAULT ''"],
  ["purpose_of_visit", "TEXT NOT NULL DEFAULT ''"], ["vip", "INTEGER NOT NULL DEFAULT 0"], ["blacklisted", "INTEGER NOT NULL DEFAULT 0"],
  ["signature", "TEXT NOT NULL DEFAULT ''"], ["consent_at", "TEXT NOT NULL DEFAULT ''"],
])}
${addCols("reservations", [
  ["account_id", "INTEGER"], ["rate_plan_id", "INTEGER"], ["external_ref", "TEXT"], ["checkin_token", "TEXT"],
  ["precheckin_at", "TEXT"], ["no_show_at", "TEXT"], ["checked_in_at", "TEXT"], ["checked_out_at", "TEXT"],
])}
CREATE UNIQUE INDEX IF NOT EXISTS idx_res_external ON reservations(external_ref) WHERE external_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_res_token ON reservations(checkin_token) WHERE checkin_token IS NOT NULL;
CREATE TABLE reservation_nights (reservation_id INTEGER NOT NULL REFERENCES reservations(id), date TEXT NOT NULL, rate INTEGER NOT NULL, PRIMARY KEY (reservation_id, date));
CREATE TABLE room_moves (id INTEGER PRIMARY KEY, reservation_id INTEGER NOT NULL REFERENCES reservations(id), from_room_id INTEGER, to_room_id INTEGER NOT NULL,
  business_date TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', user_id INTEGER, created_at TEXT NOT NULL);

CREATE TABLE rate_plans (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, derived_from INTEGER REFERENCES rate_plans(id),
  adjust_type TEXT NOT NULL DEFAULT 'none' CHECK (adjust_type IN ('none','percent_bp','fixed')), adjust_value INTEGER NOT NULL DEFAULT 0,
  refundable INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE rate_rules (id INTEGER PRIMARY KEY, room_type_id INTEGER NOT NULL REFERENCES room_types(id), rate_plan_id INTEGER REFERENCES rate_plans(id),
  start_date TEXT NOT NULL, end_date TEXT NOT NULL, dow_mask INTEGER NOT NULL DEFAULT 127, amount INTEGER NOT NULL CHECK (amount >= 0),
  priority INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL DEFAULT '');
CREATE TABLE restrictions (id INTEGER PRIMARY KEY, room_type_id INTEGER NOT NULL REFERENCES room_types(id), rate_plan_id INTEGER REFERENCES rate_plans(id),
  start_date TEXT NOT NULL, end_date TEXT NOT NULL, dow_mask INTEGER NOT NULL DEFAULT 127, min_los INTEGER, max_los INTEGER,
  cta INTEGER NOT NULL DEFAULT 0, ctd INTEGER NOT NULL DEFAULT 0, stop_sell INTEGER NOT NULL DEFAULT 0);

${addCols("tax_rules", [["components", "TEXT"], ["components_inter", "TEXT"], ["code", "TEXT NOT NULL DEFAULT ''"]])}
${addCols("folio_lines", [["tax_detail", "TEXT NOT NULL DEFAULT ''"]])}
CREATE TABLE credit_notes (id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, folio_id INTEGER NOT NULL REFERENCES folios(id), invoice_no TEXT,
  description TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), tax INTEGER NOT NULL DEFAULT 0, tax_detail TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL, business_date TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL);
CREATE TABLE cashier_shifts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), opened_at TEXT NOT NULL, closed_at TEXT,
  opening_cash INTEGER NOT NULL DEFAULT 0, counted_cash INTEGER, expected_cash INTEGER, variance INTEGER, notes TEXT NOT NULL DEFAULT '', business_date TEXT NOT NULL);

CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'corporate' CHECK (type IN ('corporate','agent','ota','other')),
  tax_id TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
  credit_limit INTEGER NOT NULL DEFAULT 0, terms_days INTEGER NOT NULL DEFAULT 30, commission_bp INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE ar_entries (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), folio_id INTEGER NOT NULL UNIQUE REFERENCES folios(id),
  amount INTEGER NOT NULL, issued_on TEXT NOT NULL, due_on TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ar_payments (id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES ar_entries(id), amount INTEGER NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL, reference TEXT NOT NULL DEFAULT '', business_date TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL);

${addCols("rooms", [["dnd", "INTEGER NOT NULL DEFAULT 0"]])}
CREATE TABLE hk_tasks (id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id), task_date TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('departure','stayover','inspect','turndown','deep')), assigned_to INTEGER REFERENCES employees(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','done')), notes TEXT NOT NULL DEFAULT '', completed_at TEXT,
  UNIQUE (room_id, task_date, type));
CREATE TABLE work_orders (id INTEGER PRIMARY KEY, room_id INTEGER REFERENCES rooms(id), location TEXT NOT NULL DEFAULT '', title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done','cancelled')), assigned_to INTEGER REFERENCES employees(id),
  blocks_room INTEGER NOT NULL DEFAULT 0, created_by INTEGER, created_at TEXT NOT NULL, closed_at TEXT);
CREATE TABLE lost_found (id INTEGER PRIMARY KEY, description TEXT NOT NULL, found_on TEXT NOT NULL, found_where TEXT NOT NULL DEFAULT '',
  room_id INTEGER REFERENCES rooms(id), reservation_id INTEGER REFERENCES reservations(id),
  status TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored','returned','disposed')), handled_note TEXT NOT NULL DEFAULT '', created_by INTEGER);

${addCols("menu_items", [["station", "TEXT NOT NULL DEFAULT 'kitchen'"]])}
CREATE TABLE menu_modifiers (id INTEGER PRIMARY KEY, menu_item_id INTEGER NOT NULL REFERENCES menu_items(id), name TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0));
${addCols("order_items", [["mods", "TEXT NOT NULL DEFAULT ''"], ["station", "TEXT NOT NULL DEFAULT 'kitchen'"], ["billed_folio_id", "INTEGER"]])}
CREATE TABLE stock_items (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, unit TEXT NOT NULL DEFAULT 'unit', qty REAL NOT NULL DEFAULT 0,
  reorder_level REAL NOT NULL DEFAULT 0, avg_cost INTEGER NOT NULL DEFAULT 0);
CREATE TABLE recipes (menu_item_id INTEGER NOT NULL REFERENCES menu_items(id), stock_item_id INTEGER NOT NULL REFERENCES stock_items(id),
  qty REAL NOT NULL CHECK (qty > 0), PRIMARY KEY (menu_item_id, stock_item_id));
CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, stock_item_id INTEGER NOT NULL REFERENCES stock_items(id), delta REAL NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('purchase','sale','wastage','adjustment')), unit_cost INTEGER NOT NULL DEFAULT 0, ref TEXT NOT NULL DEFAULT '',
  business_date TEXT NOT NULL, user_id INTEGER, created_at TEXT NOT NULL);

${addCols("employees", [["region", "TEXT NOT NULL DEFAULT ''"], ["bank_account", "TEXT NOT NULL DEFAULT ''"], ["tax_id", "TEXT NOT NULL DEFAULT ''"], ["statutory_exempt", "TEXT NOT NULL DEFAULT ''"]])}
${addCols("payslips", [["employer_cost", "INTEGER NOT NULL DEFAULT 0"], ["statutory", "TEXT NOT NULL DEFAULT ''"]])}
CREATE TABLE shifts (id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), shift_date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '', UNIQUE (employee_id, shift_date, start_time));

CREATE TABLE messages (id INTEGER PRIMARY KEY, channel TEXT NOT NULL CHECK (channel IN ('email','whatsapp','sms')), to_addr TEXT NOT NULL, template TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, reservation_id INTEGER REFERENCES reservations(id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','manual')), error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, sent_at TEXT);
CREATE TABLE external_blocks (id INTEGER PRIMARY KEY, room_type_id INTEGER NOT NULL REFERENCES room_types(id), source TEXT NOT NULL, uid TEXT NOT NULL,
  start_date TEXT NOT NULL, end_date TEXT NOT NULL, UNIQUE (source, uid));
CREATE TABLE ical_feeds (id INTEGER PRIMARY KEY, room_type_id INTEGER NOT NULL REFERENCES room_types(id), name TEXT NOT NULL, direction TEXT NOT NULL CHECK (direction IN ('export','import')),
  url TEXT NOT NULL DEFAULT '', token TEXT UNIQUE, last_sync TEXT, last_error TEXT NOT NULL DEFAULT '');
CREATE TABLE channel_outbox (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE payment_requests (id INTEGER PRIMARY KEY, folio_id INTEGER NOT NULL REFERENCES folios(id), provider TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0),
  link TEXT NOT NULL DEFAULT '', external_id TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','cancelled')),
  created_at TEXT NOT NULL, paid_at TEXT);
CREATE TABLE expenses (id INTEGER PRIMARY KEY, business_date TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', amount INTEGER NOT NULL CHECK (amount >= 0), user_id INTEGER);

${addCols("users", [["totp_secret", "TEXT NOT NULL DEFAULT ''"], ["totp_enabled", "INTEGER NOT NULL DEFAULT 0"], ["must_change_password", "INTEGER NOT NULL DEFAULT 0"]])}
`;

const V3 = `
CREATE TABLE floors (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sort_order INTEGER NOT NULL DEFAULT 0,
  cols INTEGER NOT NULL DEFAULT 12 CHECK (cols BETWEEN 2 AND 40), rows INTEGER NOT NULL DEFAULT 8 CHECK (rows BETWEEN 2 AND 40));
${addCols("rooms", [["floor_id", "INTEGER REFERENCES floors(id)"], ["plan_x", "INTEGER NOT NULL DEFAULT 0"], ["plan_y", "INTEGER NOT NULL DEFAULT 0"],
  ["plan_w", "INTEGER NOT NULL DEFAULT 1"], ["plan_h", "INTEGER NOT NULL DEFAULT 1"], ["active", "INTEGER NOT NULL DEFAULT 1"], ["notes", "TEXT NOT NULL DEFAULT ''"]])}
${addCols("room_types", [["color", "TEXT NOT NULL DEFAULT ''"]])}
CREATE TABLE floor_elements (id INTEGER PRIMARY KEY, floor_id INTEGER NOT NULL REFERENCES floors(id),
  kind TEXT NOT NULL CHECK (kind IN ('corridor','stairs','lift','lobby','reception','restaurant','entrance','toilet','storage','other')),
  label TEXT NOT NULL DEFAULT '', plan_x INTEGER NOT NULL, plan_y INTEGER NOT NULL, plan_w INTEGER NOT NULL DEFAULT 1, plan_h INTEGER NOT NULL DEFAULT 1);
`;

/**
 * Give every room that is not on a floor plan a place: one floor per distinct floor label (or "Main floor"), rooms laid out
 * left to right in number order. Safe to run again: it only touches rooms with no floor yet.
 */
export function backfillFloors(db) {
  const loose = db.prepare("SELECT id, number, floor FROM rooms WHERE floor_id IS NULL ORDER BY number").all();
  if (!loose.length) return 0;
  const byLabel = new Map();
  for (const r of loose) { const k = String(r.floor ?? "").trim() || "Main floor"; (byLabel.get(k) ?? byLabel.set(k, []).get(k)).push(r); }
  const labels = [...byLabel.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let order = (db.prepare("SELECT COALESCE(MAX(sort_order), -1) m FROM floors").get().m) + 1;
  for (const label of labels) {
    const list = byLabel.get(label), cols = 12, rows = Math.max(8, Math.ceil(list.length / cols) + 2);
    let floor = db.prepare("SELECT id FROM floors WHERE name = ?").get(label);
    if (!floor) floor = { id: Number(db.prepare("INSERT INTO floors (name, sort_order, cols, rows) VALUES (?, ?, ?, ?)").run(label, order++, cols, rows).lastInsertRowid) };
    const used = db.prepare("SELECT COUNT(*) c FROM rooms WHERE floor_id = ?").get(floor.id).c;
    list.forEach((r, i) => {
      const n = used + i;
      db.prepare("UPDATE rooms SET floor_id = ?, plan_x = ?, plan_y = ?, plan_w = 1, plan_h = 1, floor = ? WHERE id = ?").run(floor.id, n % cols, Math.floor(n / cols), label, r.id);
    });
  }
  return loose.length;
}

const V4 = `
CREATE TABLE IF NOT EXISTS login_failures (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, username TEXT NOT NULL, ip TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_lf_ts ON login_failures(ts);
CREATE INDEX IF NOT EXISTS idx_lf_user ON login_failures(username, ts);
CREATE INDEX IF NOT EXISTS idx_lf_ip ON login_failures(ip, ts);
`;

const V5 = `
ALTER TABLE reservations ADD COLUMN hold_expires_at TEXT;
CREATE INDEX IF NOT EXISTS idx_res_hold ON reservations(hold_expires_at) WHERE hold_expires_at IS NOT NULL;
`;

const V6 = `
ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS known_devices (user_id INTEGER NOT NULL REFERENCES users(id), fingerprint TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '', user_agent TEXT NOT NULL DEFAULT '', PRIMARY KEY (user_id, fingerprint));
`;

const V7 = `
ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN hash TEXT;
ALTER TABLE tax_rules ADD COLUMN deleted_at TEXT;
`;
// Chain every existing audit row (oldest first) so the log is tamper-evident from the day of the upgrade, then forbid edits.
function chainAuditLog(db) {
  const rows = db.prepare("SELECT * FROM audit_log ORDER BY id").all();
  const upd = db.prepare("UPDATE audit_log SET prev_hash = ?, hash = ? WHERE id = ?");
  let prev = "";
  for (const r of rows) { const h = auditHash(prev, r); upd.run(prev, h, r.id); prev = h; }
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;`);
}

const V8 = `
CREATE TABLE IF NOT EXISTS roles (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, base_role TEXT NOT NULL, permissions TEXT NOT NULL, created_at TEXT NOT NULL);
ALTER TABLE users ADD COLUMN role_id INTEGER REFERENCES roles(id);
`;

const V9 = `
CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, requested_by INTEGER NOT NULL REFERENCES users(id),
  requested_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled','expired')),
  decided_by INTEGER REFERENCES users(id), decided_at TEXT, note TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, id);
ALTER TABLE payroll_runs ADD COLUMN created_by INTEGER;
`;

const V10 = `
CREATE TABLE IF NOT EXISTS guest_signatures (guest_id INTEGER PRIMARY KEY REFERENCES guests(id), data TEXT NOT NULL, created_at TEXT NOT NULL);
ALTER TABLE guests ADD COLUMN passport_idx TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_guests_passport_idx ON guests(passport_idx) WHERE passport_idx != '';
INSERT INTO guest_signatures (guest_id, data, created_at) SELECT id, signature, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM guests WHERE signature != '';
UPDATE guests SET signature = '' WHERE signature != '';
`;

const V11 = `
CREATE TABLE IF NOT EXISTS guest_not_duplicates (a_id INTEGER NOT NULL, b_id INTEGER NOT NULL, by_user INTEGER, at TEXT NOT NULL, PRIMARY KEY (a_id, b_id));
CREATE TABLE IF NOT EXISTS guest_merges (id INTEGER PRIMARY KEY, kept_id INTEGER NOT NULL, merged_id INTEGER NOT NULL, merged_name TEXT NOT NULL, reservations INTEGER NOT NULL, folios INTEGER NOT NULL, by_user INTEGER, at TEXT NOT NULL);
`;

const V12 = `
ALTER TABLE rate_plans ADD COLUMN cancel_free_hours INTEGER;
ALTER TABLE rate_plans ADD COLUMN cancel_fee_kind TEXT NOT NULL DEFAULT 'none';
ALTER TABLE rate_plans ADD COLUMN cancel_fee_value INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rate_plans ADD COLUMN noshow_fee_kind TEXT NOT NULL DEFAULT 'none';
ALTER TABLE rate_plans ADD COLUMN noshow_fee_value INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rate_plans ADD COLUMN deposit_bp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rate_plans ADD COLUMN deposit_due_hours INTEGER NOT NULL DEFAULT 24;
`;

const V13 = `
CREATE TABLE IF NOT EXISTS promo_codes (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL COLLATE NOCASE, kind TEXT NOT NULL CHECK (kind IN ('percent','fixed_per_night')), value INTEGER NOT NULL CHECK (value > 0),
  stay_from TEXT, stay_to TEXT, min_los INTEGER, max_uses INTEGER, room_type_id INTEGER REFERENCES room_types(id), active INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
ALTER TABLE reservations ADD COLUMN promo_code TEXT;
CREATE INDEX IF NOT EXISTS idx_res_promo ON reservations(promo_code) WHERE promo_code IS NOT NULL;
`;

// Per-hotel plan limits (#16). The operator sets quota_rooms / quota_users in the hotel's settings (hosted provisioning API); the
// triggers enforce them for every code path. Absent or empty means unlimited, so self-hosted installs are unaffected.
const V14 = `
CREATE TRIGGER IF NOT EXISTS trg_quota_rooms BEFORE INSERT ON rooms
WHEN COALESCE((SELECT value FROM settings WHERE key = 'quota_rooms'), '') != '' AND (SELECT COUNT(*) FROM rooms) >= CAST((SELECT value FROM settings WHERE key = 'quota_rooms') AS INTEGER)
BEGIN SELECT RAISE(ABORT, 'Plan limit reached: this hotel may have at most ' || (SELECT value FROM settings WHERE key = 'quota_rooms') || ' rooms'); END;
CREATE TRIGGER IF NOT EXISTS trg_quota_users BEFORE INSERT ON users
WHEN COALESCE((SELECT value FROM settings WHERE key = 'quota_users'), '') != '' AND (SELECT COUNT(*) FROM users WHERE active = 1) >= CAST((SELECT value FROM settings WHERE key = 'quota_users') AS INTEGER)
BEGIN SELECT RAISE(ABORT, 'Plan limit reached: this hotel may have at most ' || (SELECT value FROM settings WHERE key = 'quota_users') || ' active users'); END;
`;

export // Room features, connecting rooms and booking preferences (#17).
const V15 = `
${addCols("rooms", [["features", "TEXT NOT NULL DEFAULT ''"]])}
${addCols("reservations", [["prefs", "TEXT NOT NULL DEFAULT ''"]])}
CREATE TABLE IF NOT EXISTS room_connections (a_id INTEGER NOT NULL REFERENCES rooms(id), b_id INTEGER NOT NULL REFERENCES rooms(id), PRIMARY KEY (a_id, b_id), CHECK (a_id < b_id));
`;

// Group blocks (#18): a block holds rooms of a type for a date range until its cut-off; members are ordinary reservations with group_id.
const V16 = `
CREATE TABLE IF NOT EXISTS room_groups (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, contact_guest_id INTEGER REFERENCES guests(id), account_id INTEGER REFERENCES accounts(id),
  arrival TEXT NOT NULL, departure TEXT NOT NULL, cutoff_date TEXT, status TEXT NOT NULL DEFAULT 'tentative' CHECK (status IN ('tentative','definite','cancelled')),
  master_room_billing INTEGER NOT NULL DEFAULT 0, master_folio_id INTEGER REFERENCES folios(id), notes TEXT NOT NULL DEFAULT '', released_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS room_group_blocks (group_id INTEGER NOT NULL REFERENCES room_groups(id), room_type_id INTEGER NOT NULL REFERENCES room_types(id),
  rooms INTEGER NOT NULL CHECK (rooms > 0), rate INTEGER NOT NULL CHECK (rate >= 0), PRIMARY KEY (group_id, room_type_id));
${addCols("reservations", [["group_id", "INTEGER REFERENCES room_groups(id)"]])}
CREATE INDEX IF NOT EXISTS idx_res_group ON reservations(group_id) WHERE group_id IS NOT NULL;
`;

// Packages and meal plans (#19).
const V17 = `
CREATE TABLE IF NOT EXISTS packages (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, dept TEXT NOT NULL, price INTEGER NOT NULL CHECK (price >= 0),
  per TEXT NOT NULL CHECK (per IN ('night','person_night','stay')), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS rate_plan_packages (rate_plan_id INTEGER NOT NULL REFERENCES rate_plans(id), package_id INTEGER NOT NULL REFERENCES packages(id), mode TEXT NOT NULL CHECK (mode IN ('included','extra')), PRIMARY KEY (rate_plan_id, package_id));
CREATE TABLE IF NOT EXISTS reservation_packages (reservation_id INTEGER NOT NULL REFERENCES reservations(id), package_id INTEGER NOT NULL REFERENCES packages(id), code TEXT NOT NULL, name TEXT NOT NULL, dept TEXT NOT NULL,
  price INTEGER NOT NULL, per TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('included','extra')), PRIMARY KEY (reservation_id, package_id));
`;

// Early check-in / late check-out fee tiers (#22).
const V18 = `
CREATE TABLE IF NOT EXISTS fee_tiers (kind TEXT NOT NULL CHECK (kind IN ('early_checkin','late_checkout')), time TEXT NOT NULL, fee_kind TEXT NOT NULL CHECK (fee_kind IN ('percent','fixed')), value INTEGER NOT NULL CHECK (value >= 0), PRIMARY KEY (kind, time));
`;

// Occupancy-based pricing and length-of-stay tiers (#26).
const V19 = `
${addCols("room_types", [["included_adults", "INTEGER NOT NULL DEFAULT 0"], ["included_children", "INTEGER NOT NULL DEFAULT 0"], ["extra_adult_rate", "INTEGER NOT NULL DEFAULT 0"], ["extra_child_rate", "INTEGER NOT NULL DEFAULT 0"]])}
CREATE TABLE IF NOT EXISTS los_tiers (id INTEGER PRIMARY KEY, room_type_id INTEGER REFERENCES room_types(id), rate_plan_id INTEGER REFERENCES rate_plans(id), min_nights INTEGER NOT NULL CHECK (min_nights >= 2),
  pct_bp INTEGER NOT NULL CHECK (pct_bp >= 1 AND pct_bp <= 10000), active INTEGER NOT NULL DEFAULT 1);
`;

// Guest tags and room preferences, companions, consent ledger (#21).
const V20 = `
${addCols("guests", [["tags", "TEXT NOT NULL DEFAULT ''"], ["room_prefs", "TEXT NOT NULL DEFAULT ''"]])}
CREATE TABLE IF NOT EXISTS guest_companions (id INTEGER PRIMARY KEY, reservation_id INTEGER NOT NULL REFERENCES reservations(id), name TEXT NOT NULL, relation TEXT NOT NULL DEFAULT '', age INTEGER,
  nationality TEXT NOT NULL DEFAULT '', id_number TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS consent_events (id INTEGER PRIMARY KEY, guest_id INTEGER NOT NULL REFERENCES guests(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('data_processing','marketing_email','marketing_sms','marketing_whatsapp')), granted INTEGER NOT NULL CHECK (granted IN (0,1)),
  source TEXT NOT NULL CHECK (source IN ('desk','online','import','legacy')), note TEXT NOT NULL DEFAULT '', user_id INTEGER, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_consent_guest ON consent_events(guest_id, purpose, id);
CREATE TRIGGER IF NOT EXISTS trg_consent_no_delete BEFORE DELETE ON consent_events BEGIN SELECT RAISE(ABORT, 'consent_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_consent_no_update BEFORE UPDATE ON consent_events
WHEN NEW.purpose != OLD.purpose OR NEW.granted != OLD.granted OR NEW.source != OLD.source OR NEW.at != OLD.at OR NEW.note != OLD.note OR IFNULL(NEW.user_id, -1) != IFNULL(OLD.user_id, -1)
BEGIN SELECT RAISE(ABORT, 'consent_events is append-only (only the guest link may move, when profiles are merged)'); END;
INSERT INTO consent_events (guest_id, purpose, granted, source, note, at) SELECT id, 'data_processing', 1, 'legacy', 'recorded before the consent ledger existed', consent_at FROM guests WHERE consent_at != '';
`;

// Night audit closing balances, for the roll-forward control (#23).
const V21 = `
${addCols("night_audits", [["closing_folios", "INTEGER"], ["closing_city", "INTEGER"]])}
`;

// Booking terms are fixed when the booking is made (#20).
const V22 = `
${addCols("reservations", [["policy_json", "TEXT"]])}
`;

// Payment gateway: the gateway's payment reference and refunds taken so far (#27).
const V23 = `
${addCols("payment_requests", [["provider_ref", "TEXT"], ["refunded", "INTEGER NOT NULL DEFAULT 0"]])}
`;

// Packages offered on the public booking page (#33).
const V24 = `
${addCols("packages", [["online", "INTEGER NOT NULL DEFAULT 0"]])}
`;

// Multi-room bookings: rooms booked together share a reference (#33).
const V25 = `
${addCols("reservations", [["booking_ref", "TEXT"]])}
CREATE INDEX idx_res_booking_ref ON reservations(booking_ref) WHERE booking_ref IS NOT NULL;
`;

// Channex channel-manager adapter (#32): room and rate mapping, what was last pushed (so only changes are sent), and open problems for the health card.
const V26 = `
CREATE TABLE channex_rooms (room_type_id INTEGER PRIMARY KEY REFERENCES room_types(id), remote_id TEXT NOT NULL);
CREATE TABLE channex_rates (room_type_id INTEGER NOT NULL REFERENCES room_types(id), rate_plan_id INTEGER NOT NULL DEFAULT 0, remote_id TEXT NOT NULL, PRIMARY KEY (room_type_id, rate_plan_id));
CREATE TABLE channex_sent (kind TEXT NOT NULL, ref INTEGER NOT NULL, ref2 INTEGER NOT NULL DEFAULT 0, date TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (kind, ref, ref2, date));
CREATE TABLE channel_issues (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, message TEXT NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1, resolved_at TEXT, UNIQUE (provider, kind, ref));
`;

// Groups part 2 (#18): deposit schedule, attrition clause, contract text, quoted stage, per-department master-bill routing.
const V27 = `
${addCols("room_groups", [["quoted_at", "TEXT"], ["attrition_bp", "INTEGER"], ["attrition_charge_bp", "INTEGER NOT NULL DEFAULT 10000"], ["attrition_posted_at", "TEXT"], ["contract_terms", "TEXT NOT NULL DEFAULT ''"],
  ["deposit_remind_days", "INTEGER NOT NULL DEFAULT 7"], ["auto_release_unpaid", "INTEGER NOT NULL DEFAULT 0"], ["release_grace_days", "INTEGER NOT NULL DEFAULT 3"]])}
CREATE TABLE group_deposits (id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL REFERENCES room_groups(id), seq INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', due_date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0), reminded_at TEXT, overdue_reminded_at TEXT, UNIQUE (group_id, seq));
CREATE TABLE group_routes (group_id INTEGER NOT NULL REFERENCES room_groups(id), dept TEXT NOT NULL, to_master INTEGER NOT NULL CHECK (to_master IN (0,1)), PRIMARY KEY (group_id, dept));
INSERT INTO group_routes (group_id, dept, to_master) SELECT id, 'room', 1 FROM room_groups WHERE master_room_billing = 1;
`;

// Payments (#27): a card payment that arrives after the bill was closed is recorded and flagged, not refused.
const V28 = `
${addCols("payment_requests", [["unposted", "INTEGER NOT NULL DEFAULT 0"], ["resolved_at", "TEXT"], ["resolved_note", "TEXT"]])}
`;

// #26 contract rates and undoable bulk edits; #20 payment instalments and the booking-terms change log.
const V29 = `
CREATE TABLE account_rates (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), room_type_id INTEGER NOT NULL REFERENCES room_types(id), start_date TEXT NOT NULL, end_date TEXT NOT NULL,
  dow_mask INTEGER NOT NULL DEFAULT 127, amount INTEGER NOT NULL CHECK (amount >= 0), note TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE INDEX idx_account_rates ON account_rates(account_id, room_type_id) WHERE active = 1;
CREATE TABLE rate_edits (id INTEGER PRIMARY KEY, user_id INTEGER, at TEXT NOT NULL, summary TEXT NOT NULL, undo_json TEXT NOT NULL, undone_at TEXT, undone_by INTEGER);
CREATE TABLE booking_instalments (id INTEGER PRIMARY KEY, reservation_id INTEGER NOT NULL REFERENCES reservations(id), seq INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', due_date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0), reminded_at TEXT, overdue_reminded_at TEXT, UNIQUE (reservation_id, seq));
CREATE TABLE booking_terms_log (id INTEGER PRIMARY KEY, reservation_id INTEGER NOT NULL REFERENCES reservations(id), at TEXT NOT NULL, user_id INTEGER, kind TEXT NOT NULL, from_json TEXT, to_json TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '');
CREATE TRIGGER trg_terms_log_no_delete BEFORE DELETE ON booking_terms_log BEGIN SELECT RAISE(ABORT, 'booking_terms_log is append-only'); END;
CREATE TRIGGER trg_terms_log_no_update BEFORE UPDATE ON booking_terms_log BEGIN SELECT RAISE(ABORT, 'booking_terms_log is append-only'); END;
`;

const MIGRATIONS = [
  { version: 2, name: "0.2 features: guests, rate plans, credit notes, shifts, AR, housekeeping, stock, statutory payroll, messaging, channels", sql: V2 },
  { version: 3, name: "floor plans: floors, room placement, removable rooms, room-type colours, floor elements", sql: V3, after: backfillFloors },
  { version: 4, name: "login throttle table (persisted, bounded)", sql: V4 },
  { version: 5, name: "online booking holds: reservations.hold_expires_at", sql: V5 },
  { version: 6, name: "sessions: device, address, last seen; user email; known devices", sql: V6 },
  { version: 7, name: "audit log: hash chain and append-only triggers; soft-delete for tax rules", sql: V7, after: chainAuditLog },
  { version: 8, name: "custom roles", sql: V8 },
  { version: 9, name: "approvals (four-eyes); payroll run creator", sql: V9 },
  { version: 10, name: "PII: signatures in their own table, blind index for passport search", sql: V10 },
  { version: 11, name: "guest merge: dismissed pairs and merge history", sql: V11 },
  { version: 12, name: "booking policies on rate plans", sql: V12 },
  { version: 13, name: "promo codes", sql: V13 },
  { version: 14, name: "per-hotel plan limits", sql: V14 },
  { version: 15, name: "room features, connecting rooms, booking preferences", sql: V15 },
  { version: 16, name: "group blocks", sql: V16 },
  { version: 17, name: "packages and meal plans", sql: V17 },
  { version: 18, name: "early check-in and late check-out fee tiers", sql: V18 },
  { version: 19, name: "occupancy pricing and length-of-stay tiers", sql: V19 },
  { version: 20, name: "guest tags, companions, consent ledger", sql: V20 },
  { version: 21, name: "night audit closing balances", sql: V21 },
  { version: 22, name: "booking terms snapshot", sql: V22 },
  { version: 23, name: "payment gateway references and refunds", sql: V23 },
  { version: 24, name: "packages offered online", sql: V24 },
  { version: 25, name: "multi-room bookings: shared booking reference", sql: V25 },
  { version: 26, name: "Channex adapter: mappings, sent state, channel issues", sql: V26 },
  { version: 27, name: "groups: deposit schedule, attrition, contract text, routing rules", sql: V27 },
  { version: 28, name: "payments: card payments after the bill closed", sql: V28 },
  { version: 29, name: "contract rates, undoable bulk edits, payment instalments, booking terms log", sql: V29 },
];

export function migrate(db) {
  let current = db.prepare("PRAGMA user_version").get().user_version;
  if (current === 0) { db.exec("PRAGMA user_version = 1"); current = 1; }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      m.after?.(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${m.version} failed: ${err.message}`);
    }
  }
  return db.prepare("PRAGMA user_version").get().user_version;
}
