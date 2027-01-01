// Field-level protection for identity data (#12). ID number, passport number, date of birth and visa number are stored encrypted
// (AES-256-GCM, key derived from the operator's PII_KEY and a per-hotel salt), shown masked by default, revealed only by an action
// that is written to the audit log, and can be purged after a retention period. The key never enters the database or the backups.
// Without PII_KEY nothing is encrypted and the dashboard says so. Losing PII_KEY makes the encrypted fields unreadable.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from "node:crypto";
import { AppError, audit, getSetting, need, setSetting, tx } from "./db.js";

export const SENSITIVE = ["id_number", "passport_no", "date_of_birth", "visa_no"];
const PREFIX = "pii1:", MASK = "•";
const keyCache = new Map();

export const piiEnabled = (env = process.env) => typeof env.PII_KEY === "string" && env.PII_KEY.length >= 16;

function keys(db, key = process.env.PII_KEY, saltHex = null) {
  need(typeof key === "string" && key.length >= 16, "PII_KEY (16+ characters) is not set on the server", 503, "not_configured");
  let salt = saltHex ?? getSetting(db, "pii_salt");
  if (!salt) { salt = randomBytes(16).toString("hex"); setSetting(db, "pii_salt", salt); }
  const ck = salt + "|" + key;
  if (!keyCache.has(ck)) {
    const master = scryptSync(key, Buffer.from(salt, "hex"), 32);
    keyCache.set(ck, { enc: createHmac("sha256", master).update("enc").digest(), idx: createHmac("sha256", master).update("idx").digest() });
    if (keyCache.size > 50) keyCache.delete(keyCache.keys().next().value);
  }
  return keyCache.get(ck);
}

export const isEncrypted = (v) => typeof v === "string" && v.startsWith(PREFIX);
export function encryptField(db, field, value) {
  if (!value || isEncrypted(value) || !piiEnabled()) return value;
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", keys(db).enc, iv); c.setAAD(Buffer.from(field));
  const ct = Buffer.concat([c.update(String(value), "utf8"), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
export function decryptField(db, field, value) {
  if (!isEncrypted(value)) return value ?? "";
  if (!piiEnabled()) return "[encrypted: PII_KEY missing]";
  try {
    const raw = Buffer.from(value.slice(PREFIX.length), "base64");
    const d = createDecipheriv("aes-256-gcm", keys(db).enc, raw.subarray(0, 12)); d.setAAD(Buffer.from(field)); d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch { return "[encrypted: wrong PII_KEY]"; }
}
/** Searchable fingerprint of an identifier (exact match only). */
export const blindIndex = (db, value) => (piiEnabled() && value ? createHmac("sha256", keys(db).idx).update(String(value).replace(/\s+/g, "").toUpperCase()).digest("hex") : "");

/** "A1234567" -> "••••4567". Short values, and dates of birth (no part of a date is safe to show), are fully hidden. */
export function mask(value, field = "") {
  const v = String(value ?? ""); if (!v) return "";
  return v.length <= 4 || field === "date_of_birth" ? MASK.repeat(v.length) : MASK.repeat(4) + v.slice(-4);
}
export const isMasked = (v) => typeof v === "string" && v.startsWith(MASK);

/** Plain-text copy of a guest row (sensitive fields decrypted). Internal use; never send to a client without masking or an audit entry. */
export function decryptGuest(db, row) {
  if (!row) return row;
  const out = { ...row };
  for (const f of SENSITIVE) if (f in out) out[f] = decryptField(db, f, out[f]);
  return out;
}
/** Copy for display: sensitive fields masked, signature replaced by a flag. */
export function maskedGuest(db, row) {
  const out = decryptGuest(db, row); delete out.passport_idx;
  for (const f of SENSITIVE) if (f in out) out[f] = mask(out[f], f);
  if ("signature" in out) { out.has_signature = !!db.prepare("SELECT 1 FROM guest_signatures WHERE guest_id = ?").get(row.id); delete out.signature; }
  return out;
}

/** Full values for one guest, with an audit entry saying who looked and at what. */
export function revealGuest(db, user, id, purpose = "") {
  const row = db.prepare("SELECT * FROM guests WHERE id = ?").get(id);
  need(row, "Guest not found", 404, "not_found");
  need(typeof purpose === "string" && purpose.trim().length >= 3, "Say why you need to see the full ID details");
  const g = decryptGuest(db, row);
  audit(db, user?.id, "pii.view", "guest", id, { fields: SENSITIVE.filter((f) => g[f]), purpose: purpose.trim().slice(0, 120) });
  return Object.fromEntries(["id_type", ...SENSITIVE].map((k) => [k, g[k] ?? ""]));
}

export const getSignature = (db, guestId) => db.prepare("SELECT data FROM guest_signatures WHERE guest_id = ?").get(guestId)?.data ?? "";
export function setSignature(db, guestId, data) {
  if (!data) db.prepare("DELETE FROM guest_signatures WHERE guest_id = ?").run(guestId);
  else db.prepare("INSERT INTO guest_signatures (guest_id, data, created_at) VALUES (?, ?, ?) ON CONFLICT(guest_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at").run(guestId, data, new Date().toISOString());
}

/** Encrypt every plaintext sensitive value already stored (idempotent). Returns how many fields were converted. */
export function encryptExisting(db) {
  need(piiEnabled(), "PII_KEY (16+ characters) is not set", 503, "not_configured");
  let n = 0;
  for (const row of db.prepare("SELECT id, passport_no, id_number, date_of_birth, visa_no FROM guests").all()) {
    const sets = [], vals = [];
    for (const f of SENSITIVE) if (row[f] && !isEncrypted(row[f])) { sets.push(`${f} = ?`); vals.push(encryptField(db, f, row[f])); n++; }
    if (row.passport_no && !isEncrypted(row.passport_no)) { sets.push("passport_idx = ?"); vals.push(blindIndex(db, row.passport_no)); }
    if (sets.length) db.prepare(`UPDATE guests SET ${sets.join(", ")} WHERE id = ?`).run(...vals, row.id);
  }
  return n;
}

export function piiStatus(db) {
  const rows = db.prepare("SELECT passport_no, id_number, date_of_birth, visa_no FROM guests").all();
  let total = 0, plain = 0;
  for (const r of rows) for (const f of SENSITIVE) if (r[f]) { total++; if (!isEncrypted(r[f])) plain++; }
  return { enabled: piiEnabled(), fields_stored: total, fields_unencrypted: plain };
}

/** Blank identity data (and the signature) for guests whose last departure is older than `days`. Names and stay history are kept. */
export function purgeIdData(db, user, days) {
  need(Number.isInteger(days) && days >= 30, "days must be a whole number of at least 30");
  const cutoff = new Date(Date.parse(getSetting(db, "business_date") + "T00:00:00Z") - days * 86400000).toISOString().slice(0, 10);
  const ids = db.prepare(`SELECT g.id FROM guests g JOIN reservations r ON r.guest_id = g.id
    WHERE (g.id_number != '' OR g.passport_no != '' OR g.date_of_birth != '' OR g.visa_no != '' OR EXISTS (SELECT 1 FROM guest_signatures s WHERE s.guest_id = g.id) OR EXISTS (SELECT 1 FROM guest_companions c JOIN reservations r2 ON r2.id = c.reservation_id WHERE r2.guest_id = g.id AND c.id_number != ''))
    GROUP BY g.id HAVING MAX(r.check_out) < ? AND SUM(CASE WHEN r.status IN ('reserved','checked_in') THEN 1 ELSE 0 END) = 0`).all(cutoff).map((r) => r.id);
  for (const id of ids) {
    db.prepare("UPDATE guests SET id_number = '', passport_no = '', passport_idx = '', date_of_birth = '', visa_no = '', visa_type = '', visa_expiry = '', passport_issue_place = '', passport_issue_date = '', passport_expiry = '', id_type = '' WHERE id = ?").run(id);
    db.prepare("DELETE FROM guest_signatures WHERE guest_id = ?").run(id);
    db.prepare("UPDATE guest_companions SET id_number = '' WHERE reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?)").run(id);
  }
  audit(db, user?.id, "pii.purge", "guest", "", { days, cutoff, guests: ids.length });
  return { purged: ids.length, cutoff };
}

/** Re-encrypt every stored identity field under a new key and a fresh salt, and rebuild the passport blind index.
 *  All or nothing: the old key is checked on every field first, and the work runs in one transaction. */
export function rotatePiiKey(db, user, oldKey, newKey) {
  need(typeof oldKey === "string" && oldKey.length >= 16, "The old key must be 16+ characters");
  need(typeof newKey === "string" && newKey.length >= 16, "The new key must be 16+ characters (16 or more)");
  need(oldKey !== newKey, "The new key must differ from the old key");
  const oldSalt = getSetting(db, "pii_salt"), oldK = oldSalt ? keys(db, oldKey, oldSalt) : null;
  const newSalt = randomBytes(16).toString("hex"), newK = keys(db, newKey, newSalt);
  const open = (field, v) => {
    if (!isEncrypted(v)) return v;
    need(oldK, "The old key does not open the stored data", 400, "wrong_old_key");
    try {
      const raw = Buffer.from(v.slice(PREFIX.length), "base64");
      const d = createDecipheriv("aes-256-gcm", oldK.enc, raw.subarray(0, 12)); d.setAAD(Buffer.from(field)); d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
    } catch { throw new AppError("The old key does not open the stored data; nothing was changed", 400, "wrong_old_key"); }
  };
  const seal = (field, v) => {
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", newK.enc, iv); c.setAAD(Buffer.from(field));
    const ct = Buffer.concat([c.update(v, "utf8"), c.final()]);
    return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
  };
  let fields = 0;
  tx(db, () => {
    for (const row of db.prepare("SELECT id, passport_no, id_number, date_of_birth, visa_no FROM guests").all()) {
      const sets = [], vals = [];
      let passport = "";
      for (const f of SENSITIVE) if (row[f]) { const plain = open(f, row[f]); if (f === "passport_no") passport = plain; sets.push(`${f} = ?`); vals.push(seal(f, plain)); fields++; }
      if (passport) { sets.push("passport_idx = ?"); vals.push(createHmac("sha256", newK.idx).update(passport.replace(/\s+/g, "").toUpperCase()).digest("hex")); }
      if (sets.length) db.prepare(`UPDATE guests SET ${sets.join(", ")} WHERE id = ?`).run(...vals, row.id);
    }
    setSetting(db, "pii_salt", newSalt);
    audit(db, user?.id, "pii.rotate", "settings", "pii_key", { fields });
  });
  return { fields };
}
