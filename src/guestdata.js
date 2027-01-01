// Guest data quality (#21): companions on a booking and the consent ledger. Leaf-ish module (db, pii, tags only).
import { audit, need, tx } from "./db.js";
import { decryptField, encryptField, mask } from "./pii.js";

const PURPOSES = ["data_processing", "marketing_email", "marketing_sms", "marketing_whatsapp"], SOURCES = ["desk", "online", "import", "legacy"];

// ---- consent ledger: append-only events; the latest event per purpose is the current state ----
export function recordConsent(db, user, guestId, { purpose, granted, source = "desk", note = "" }) {
  need(PURPOSES.includes(purpose), `purpose must be one of ${PURPOSES.join(", ")}`);
  need(SOURCES.includes(source), `source must be one of ${SOURCES.join(", ")}`);
  need(db.prepare("SELECT 1 FROM guests WHERE id = ?").get(guestId), "Guest not found", 404, "not_found");
  const id = Number(db.prepare("INSERT INTO consent_events (guest_id, purpose, granted, source, note, user_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(guestId, purpose, granted ? 1 : 0, source, String(note).slice(0, 200), user?.id ?? null, new Date().toISOString()).lastInsertRowid);
  audit(db, user?.id, granted ? "consent.grant" : "consent.withdraw", "guest", guestId, { purpose, source });
  return { id };
}
export function consentState(db, guestId) {
  const history = db.prepare("SELECT c.id, c.purpose, c.granted, c.source, c.note, c.at, u.username by_user FROM consent_events c LEFT JOIN users u ON u.id = c.user_id WHERE c.guest_id = ? ORDER BY c.id").all(guestId);
  const purposes = Object.fromEntries(PURPOSES.map((p) => { const last = [...history].reverse().find((h) => h.purpose === p); return [p, last ? { granted: !!last.granted, at: last.at, source: last.source } : { granted: false, at: null, source: null }]; }));
  return { purposes, history: history.map((h) => ({ ...h, granted: !!h.granted })) };
}
export const hasConsent = (db, guestId, purpose) => consentState(db, guestId).purposes[purpose]?.granted === true;

// ---- companions ----
const reservation = (db, id) => { const r = db.prepare("SELECT id, status FROM reservations WHERE id = ?").get(id); need(r, "Reservation not found", 404, "not_found"); return r; };

export function addCompanion(db, user, resId, b) {
  return tx(db, () => {
    reservation(db, resId);
    need(typeof b.name === "string" && b.name.trim(), "A name is required");
    need(b.age === undefined || b.age === null || b.age === "" || (Number.isInteger(Number(b.age)) && Number(b.age) >= 0 && Number(b.age) <= 120), "age must be a whole number from 0 to 120");
    need(db.prepare("SELECT COUNT(*) c FROM guest_companions WHERE reservation_id = ?").get(resId).c < 19, "At most 19 companions per booking");
    const id = Number(db.prepare("INSERT INTO guest_companions (reservation_id, name, relation, age, nationality, id_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(resId, b.name.trim().slice(0, 120), String(b.relation ?? "").slice(0, 40), b.age === undefined || b.age === null || b.age === "" ? null : Number(b.age), String(b.nationality ?? "").slice(0, 60),
        encryptField(db, "id_number", String(b.id_number ?? "").trim().slice(0, 60)), new Date().toISOString()).lastInsertRowid);
    audit(db, user?.id, "companion.add", "reservation", resId, { companion: id, has_id: !!b.id_number });
    return { id };
  });
}
export function listCompanions(db, resId, { full = false } = {}) {
  return db.prepare("SELECT * FROM guest_companions WHERE reservation_id = ? ORDER BY id").all(resId).map((c) => {
    const id = decryptField(db, "id_number", c.id_number);
    return { id: c.id, name: c.name, relation: c.relation, age: c.age, nationality: c.nationality, id_number: full ? id : mask(id, "id_number") };
  });
}
export function removeCompanion(db, user, resId, companionId) {
  const info = db.prepare("DELETE FROM guest_companions WHERE id = ? AND reservation_id = ?").run(companionId, resId);
  need(info.changes === 1, "Companion not found", 404, "not_found");
  audit(db, user?.id, "companion.remove", "reservation", resId, { companion: companionId });
  return { ok: true };
}
