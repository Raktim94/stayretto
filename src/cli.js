// Usage: node src/cli.js init   — create the first owner account (prints a one-time password)
//        node src/cli.js demo   — load a small fictional hotel so you can click around
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openDb, setSetting, businessDate } from "./db.js";
import { createUser } from "./auth.js";

const path = process.env.DB_PATH ?? "./data/hotel.db";
if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
const noDb = ["restore", "verify", "tenant"].includes(process.argv[2]);
const db = noDb ? null : openDb(path);
const cmd = process.argv[2];

function ensureOwner() {
  if (db.prepare("SELECT 1 FROM users WHERE role = 'owner'").get()) return console.log("An owner account already exists; nothing changed.");
  const password = process.env.ADMIN_PASSWORD ?? randomBytes(9).toString("base64url");
  createUser(db, { username: process.env.ADMIN_USER ?? "owner", name: "Owner", role: "owner", password });
  console.log(`Created owner account.\n  username: ${process.env.ADMIN_USER ?? "owner"}\n  password: ${process.env.ADMIN_PASSWORD ? "(the ADMIN_PASSWORD you set)" : password}\nSign in, then change it and create staff accounts.`);
}

if (cmd === "init") ensureOwner();
else if (cmd === "demo") {
  ensureOwner();
  if (db.prepare("SELECT 1 FROM rooms").get()) { console.log("Rooms already exist; skipping demo data."); process.exit(0); }
  setSetting(db, "hotel_name", "Demo Residency");
  setSetting(db, "currency", "USD");
  const t = db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES (?, ?, ?, ?)");
  const std = Number(t.run("Standard", 8000, 2, 1).lastInsertRowid), dlx = Number(t.run("Deluxe", 12000, 3, 1).lastInsertRowid);
  const rm = db.prepare("INSERT INTO rooms (number, room_type_id, floor) VALUES (?, ?, ?)");
  for (const n of ["101", "102", "103", "104"]) rm.run(n, std, "1");
  for (const n of ["201", "202"]) rm.run(n, dlx, "2");
  const tax = db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp) VALUES (?, ?, ?, ?, ?)");
  tax.run("room", "Room tax (demo)", 0, null, 1000); tax.run("restaurant", "Food tax (demo)", 0, null, 500);
  const mi = db.prepare("INSERT INTO menu_items (category, name, price) VALUES (?, ?, ?)");
  for (const [c, n, p] of [["Mains", "Paneer butter masala", 950], ["Mains", "Grilled chicken", 1250], ["Starters", "Tomato soup", 450], ["Drinks", "Fresh lime soda", 300], ["Desserts", "Gulab jamun", 400]]) mi.run(c, n, p);
  const tb = db.prepare("INSERT INTO dining_tables (name, seats) VALUES (?, ?)");
  for (const n of ["T1", "T2", "T3"]) tb.run(n, 4);
  const emp = db.prepare("INSERT INTO employees (name, department, job_title, pay_type, base_amount) VALUES (?, ?, ?, ?, ?)");
  emp.run("Asha Verma", "Front desk", "Receptionist", "monthly", 120000); emp.run("Ravi Das", "Housekeeping", "Room attendant", "hourly", 800); emp.run("Meera Nair", "Restaurant", "Waiter", "hourly", 900);
  console.log(`Demo hotel loaded (business date ${businessDate(db)}).`);
} else if (cmd === "backup") {
  const { runBackup } = await import("./backup.js");
  const out = await runBackup(db, { dir: process.env.BACKUP_DIR ?? "./backups" });
  if (!out.ok) { console.error(`Backup FAILED: ${out.error}`); process.exit(1); }
  console.log(`Backup written, verified and restore-tested: ${out.file} (${out.bytes} bytes${out.encrypted ? ", encrypted" : ", NOT encrypted: set BACKUP_PASSPHRASE"}${out.offsite === true ? ", copied off-site" : out.offsite === false ? ", OFF-SITE COPY FAILED (see settings backup_offsite_error)" : ", no off-site copy configured"})`);
} else if (cmd === "restore") {
  const { restoreFrom } = await import("./backup.js");
  const file = process.argv[3];
  if (!file || process.argv[4] !== "--yes") { console.log("Usage: node src/cli.js restore <backup-file> --yes   (stop the server first; the current database is kept next to it)"); process.exit(1); }
  const r = restoreFrom(file, path);
  console.log(`Restored ${r.restored}. Previous database kept as ${r.previous_copy ?? "(none)"}. Users in backup: ${r.users}.`);
} else if (cmd === "pii-encrypt") {
  const { encryptExisting } = await import("./pii.js");
  console.log(`Encrypted ${encryptExisting(db)} stored ID fields. Keep PII_KEY safe: without it they cannot be read.`);
} else if (cmd === "pii-rotate") {
  const { rotatePiiKey } = await import("./pii.js");
  if (!process.env.PII_KEY_OLD || !process.env.PII_KEY_NEW) { console.log("Usage: PII_KEY_OLD='...' PII_KEY_NEW='...' node src/cli.js pii-rotate   (stop the server first, take a backup, then start it with PII_KEY set to the new key)"); process.exit(1); }
  try { console.log(`Re-encrypted ${rotatePiiKey(db, null, process.env.PII_KEY_OLD, process.env.PII_KEY_NEW).fields} stored ID fields under the new key. Start the server with PII_KEY set to the new key; backups made before this still need the old key.`); }
  catch (e) { console.error(`Rotation failed, nothing changed: ${e.message}`); process.exit(1); }
} else if (cmd === "verify") {
  const { verifyBackup } = await import("./backup.js");
  const r = verifyBackup(process.argv[3]); console.log(r.ok ? `OK: ${r.users} users, schema v${r.schema_version}` : `NOT USABLE: ${r.error}`); process.exit(r.ok ? 0 : 1);
} else if (cmd === "user") {
  const [, , , username, role, name] = process.argv;
  if (!username || !role || !name || !process.env.NEW_USER_PASSWORD) { console.log("Usage: NEW_USER_PASSWORD='...' node src/cli.js user <username> <role> <full name>"); process.exit(1); }
  createUser(db, { username, name, role, password: process.env.NEW_USER_PASSWORD }); console.log(`Created ${role} account ${username}.`);
} else if (cmd === "tenant") {
  const { provisionTenant } = await import("./hosted.js");
  const [, , , slug, hotelName] = process.argv;
  if (!process.env.TENANT_DIR || !slug || !hotelName || !process.env.OWNER_PASSWORD) { console.log("Usage: TENANT_DIR=./tenants OWNER_PASSWORD='...' node src/cli.js tenant <slug> <hotel name>"); process.exit(1); }
  provisionTenant(process.env.TENANT_DIR, slug, { hotelName, ownerPassword: process.env.OWNER_PASSWORD }); console.log(`Hotel "${hotelName}" created at ${slug}.<your base domain>; sign in as owner.`);
} else console.log("Usage: node src/cli.js init | demo | backup | restore <file> --yes | verify <file> | pii-encrypt | pii-rotate | user <username> <role> <name> | tenant <slug> <hotel name>");
