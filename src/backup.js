// Consistent database snapshots: private files, optional AES-256-GCM encryption with an owner-held passphrase, retention,
// verification, an automated restore test, optional off-site copy, and a persisted "last good backup" record for the dashboard.
// A backup you have never restored is not a backup, so every run restores the snapshot into a scratch copy and checks it.
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getSetting, setSetting, audit, verifyAuditChain } from "./db.js";
import { putFile } from "./s3.js";

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
const MAGIC = Buffer.from("NDRBK1\n"), CHUNK = 1 << 20;
const BACKUP_NAME = /^hotel-\d{8}-\d{6}(-\d+)?\.db(\.enc)?$/;

/** A directory only the server's user can read (0700). Created if missing, tightened if it already exists. */
export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours to change (for example a mounted volume) */ }
  return dir;
}
/** A fresh private scratch directory for temporary copies. */
export const scratchDir = (base = tmpdir()) => mkdtempSync(join(base, "hotel-bk-")); // mkdtemp creates it 0700

function deriveKey(passphrase, salt) {
  if (typeof passphrase !== "string" || passphrase.length < 12) throw new Error("BACKUP_PASSPHRASE must be at least 12 characters");
  return scryptSync(passphrase, salt, 32);
}

/** File layout: magic(7) | salt(16) | iv(12) | ciphertext | GCM tag(16). Read and written in 1 MB chunks, so memory use is constant. */
export function encryptFile(src, dest, passphrase) {
  const salt = randomBytes(16), iv = randomBytes(12), header = Buffer.concat([MAGIC, salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv); cipher.setAAD(MAGIC);
  const inFd = openSync(src, "r"), outFd = openSync(dest, "w", 0o600), buf = Buffer.alloc(CHUNK);
  try {
    writeSync(outFd, header);
    for (let n; (n = readSync(inFd, buf, 0, CHUNK, null)) > 0;) writeSync(outFd, cipher.update(buf.subarray(0, n)));
    writeSync(outFd, cipher.final()); writeSync(outFd, cipher.getAuthTag());
  } finally { closeSync(inFd); closeSync(outFd); }
}

export function decryptFile(src, dest, passphrase) {
  const size = statSync(src).size, headLen = MAGIC.length + 28;
  if (size < headLen + 16) throw new Error("Not an encrypted backup");
  const fd = openSync(src, "r");
  const out = openSync(dest, "w", 0o600);
  try {
    const head = Buffer.alloc(headLen); readSync(fd, head, 0, headLen, 0);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Not an encrypted backup");
    const tag = Buffer.alloc(16); readSync(fd, tag, 0, 16, size - 16);
    const d = createDecipheriv("aes-256-gcm", deriveKey(passphrase, head.subarray(7, 23)), head.subarray(23, 35)); d.setAAD(MAGIC); d.setAuthTag(tag);
    const buf = Buffer.alloc(CHUNK); let pos = headLen; const end = size - 16;
    while (pos < end) { const n = readSync(fd, buf, 0, Math.min(CHUNK, end - pos), pos); pos += n; writeSync(out, d.update(buf.subarray(0, n))); }
    d.final();
  } catch (e) {
    closeSync(out); closeSync(fd); try { unlinkSync(dest); } catch {}
    throw new Error(/Unsupported state|auth|bad decrypt|decrypt/i.test(e.message) ? "Wrong passphrase, or the backup file is damaged" : e.message);
  }
  closeSync(out); closeSync(fd);
}

const isEncrypted = (file) => { try { const fd = openSync(file, "r"), b = Buffer.alloc(MAGIC.length); readSync(fd, b, 0, b.length, 0); closeSync(fd); return b.equals(MAGIC); } catch { return false; } };

/** Row counts and a money checksum, used to compare a restored copy with the snapshot it came from. */
function fingerprint(db) {
  const n = (t) => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
  return { users: n("users"), guests: n("guests"), reservations: n("reservations"), folio_lines: n("folio_lines"),
    money: db.prepare("SELECT COALESCE(SUM(amount), 0) a, COALESCE(SUM(tax), 0) t FROM folio_lines").get() };
}

export function verifyBackup(file, passphrase = process.env.BACKUP_PASSPHRASE) {
  let tmp = null, path = file;
  try {
    if (isEncrypted(file)) { tmp = scratchDir(); path = join(tmp, "plain.db"); decryptFile(file, path, passphrase); }
    const db = new DatabaseSync(path, { readOnly: true });
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const fk = db.prepare("PRAGMA foreign_key_check").all().length;
    const users = db.prepare("SELECT COUNT(*) c FROM users").get().c;
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const fp = fingerprint(db);
    db.close();
    if (integrity !== "ok") return { ok: false, error: integrity };
    if (fk) return { ok: false, error: `${fk} foreign-key violations` };
    return { ok: true, users, schema_version: version, fingerprint: fp };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (tmp) rmSync(tmp, { recursive: true, force: true }); }
}

/** Write a verified snapshot into `dir`. With a passphrase the file is encrypted (`.db.enc`) and the plain copy never stays on disk. */
export function backupTo(db, dir, keep = 14, { passphrase = process.env.BACKUP_PASSPHRASE } = {}) {
  privateDir(dir);
  let name = `hotel-${stamp()}`;
  for (let i = 1; existsSync(join(dir, name + ".db")) || existsSync(join(dir, name + ".db.enc")); i++) name = `hotel-${stamp()}-${i}`;
  const work = scratchDir(dir), plain = join(work, "snapshot.db");
  let file = join(dir, name + ".db"), fp;
  try {
    db.exec(`VACUUM INTO '${plain.replace(/'/g, "''")}'`);
    chmodSync(plain, 0o600);
    const snap = verifyBackup(plain);
    if (!snap.ok) throw new Error(`Backup verification failed: ${snap.error}`);
    fp = snap.fingerprint;
    if (passphrase) { file += ".enc"; encryptFile(plain, file, passphrase); }
    else { copyFileSync(plain, file); chmodSync(file, 0o600); }
  } finally { rmSync(work, { recursive: true, force: true }); }
  // restore test: bring the stored file back exactly as a restore would, and compare it with the snapshot
  const check = verifyBackup(file, passphrase);
  const same = check.ok && JSON.stringify(check.fingerprint) === JSON.stringify(fp);
  if (!same) { unlinkSync(file); throw new Error(`Backup verification failed: ${check.ok ? "restored copy differs from the snapshot" : check.error}`); }
  // oldest first by modification time (names within the same second do not sort reliably); the file just written is never removed
  const all = readdirSync(dir).filter((f) => BACKUP_NAME.test(f) && f !== basename(file)).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => a.t - b.t || (a.f < b.f ? -1 : 1));
  for (const old of all.slice(0, Math.max(0, all.length + 1 - Math.max(1, keep)))) unlinkSync(join(dir, old.f));
  return { file, bytes: statSync(file).size, encrypted: !!passphrase, restore_tested: true, ...check };
}

/** Replace the live database file with a verified backup. The server must be stopped. The old file is kept alongside. */
export function restoreFrom(backupFile, dbPath, { passphrase = process.env.BACKUP_PASSPHRASE } = {}) {
  const check = verifyBackup(backupFile, passphrase);
  if (!check.ok) throw new Error(`Backup is not usable: ${check.error}`);
  mkdirSync(dirname(dbPath), { recursive: true });
  let kept = null;
  if (existsSync(dbPath)) { kept = `${dbPath}.before-restore-${stamp()}`; copyFileSync(dbPath, kept); }
  for (const ext of ["-wal", "-shm"]) if (existsSync(dbPath + ext)) unlinkSync(dbPath + ext);
  if (isEncrypted(backupFile)) decryptFile(backupFile, dbPath, passphrase); else copyFileSync(backupFile, dbPath);
  return { restored: dbPath, previous_copy: kept, ...check };
}

// ---- off-site copy ----
export function offsiteConfig(env = process.env) {
  if (env.BACKUP_S3_ENDPOINT && env.BACKUP_S3_BUCKET && env.BACKUP_S3_ACCESS_KEY && env.BACKUP_S3_SECRET_KEY)
    return { kind: "s3", endpoint: env.BACKUP_S3_ENDPOINT, bucket: env.BACKUP_S3_BUCKET, region: env.BACKUP_S3_REGION ?? "us-east-1", prefix: (env.BACKUP_S3_PREFIX ?? "nodedr-hotel/").replace(/^\/+/, ""), accessKey: env.BACKUP_S3_ACCESS_KEY, secretKey: env.BACKUP_S3_SECRET_KEY };
  if (env.BACKUP_AFTER_COMMAND) return { kind: "command", command: env.BACKUP_AFTER_COMMAND };
  return null;
}
/** Copy a finished backup off the machine: S3-compatible storage, or an operator command (rclone, scp, sftp...) run with the file path as its only argument. */
export async function sendOffsite(file, cfg) {
  if (cfg.kind === "s3") return putFile(file, { ...cfg, key: cfg.prefix + basename(file) });
  return new Promise((resolve, reject) => execFile(cfg.command, [file], { timeout: 600_000 }, (err, _o, stderr) => (err ? reject(new Error(`BACKUP_AFTER_COMMAND failed: ${String(stderr || err.message).slice(0, 200)}`)) : resolve({ command: cfg.command }))));
}

/** One full run: snapshot, verify, restore-test, copy off-site, and record the result for the dashboard. Never throws; returns { ok, ... }. */
export async function runBackup(db, { dir = process.env.BACKUP_DIR, keep = Number(process.env.BACKUP_KEEP ?? 14), user = null } = {}) {
  const now = () => new Date().toISOString();
  let out;
  try {
    out = backupTo(db, dir, keep);
    setSetting(db, "backup_last_ok_at", now()); setSetting(db, "backup_last_error", ""); setSetting(db, "backup_last_file", basename(out.file));
    setSetting(db, "backup_last_encrypted", out.encrypted ? "1" : "0"); setSetting(db, "backup_last_restore_test_at", now());
  } catch (e) {
    setSetting(db, "backup_last_error", `${now()} ${e.message}`.slice(0, 300)); audit(db, user?.id, "backup.failed", "backup", "", e.message.slice(0, 200));
    return { ok: false, error: e.message };
  }
  const chain = verifyAuditChain(db); // tamper check rides along with every backup
  setSetting(db, "audit_chain_broken_at", chain.ok ? "" : String(chain.broken_at)); setSetting(db, "audit_chain_head", chain.head);
  if (!chain.ok) audit(db, user?.id, "audit.chain_broken", "audit_log", chain.broken_at, "hash chain does not verify");
  const cfg = offsiteConfig();
  let offsite = null;
  if (cfg) {
    try { await sendOffsite(out.file, cfg); setSetting(db, "backup_offsite_ok_at", now()); setSetting(db, "backup_offsite_error", ""); offsite = true; }
    catch (e) { setSetting(db, "backup_offsite_error", `${now()} ${e.message}`.slice(0, 300)); audit(db, user?.id, "backup.offsite_failed", "backup", out.file, e.message.slice(0, 200)); offsite = false; }
  }
  audit(db, user?.id, "backup.run", "backup", out.file, { encrypted: out.encrypted, offsite });
  return { ok: true, file: out.file, bytes: out.bytes, encrypted: out.encrypted, restore_tested: true, offsite };
}

/** Health for the dashboard: what the owner needs to know about backups right now. */
export function backupHealth(db, env = process.env) {
  const configured = !!env.BACKUP_DIR, last = getSetting(db, "backup_last_ok_at") || null, error = getSetting(db, "backup_last_error") || null;
  const cfg = offsiteConfig(env), offsiteOk = getSetting(db, "backup_offsite_ok_at") || null, offsiteError = getSetting(db, "backup_offsite_error") || null;
  const hours = last ? (Date.now() - Date.parse(last)) / 3600_000 : null;
  const maxAge = Number(env.BACKUP_INTERVAL_HOURS ?? 24) * 1.5 + 1;
  let status = "ok";
  if (!configured) status = "not_configured"; else if (!last) status = "never"; else if (hours > maxAge || error) status = "stale";
  return { status, configured, last_ok_at: last, hours_since: hours === null ? null : Math.round(hours), last_error: error, encrypted: getSetting(db, "backup_last_encrypted") === "1",
    offsite_configured: !!cfg, offsite_ok_at: offsiteOk, offsite_error: offsiteError };
}
