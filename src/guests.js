// Guest profiles, repeat-guest history, registration data, and data-protection tools (export and erasure).
import { audit, businessDate, need } from "./db.js";
import { cleanTags } from "./tags.js";
import { consentState, listCompanions, recordConsent } from "./guestdata.js";
import { SENSITIVE, blindIndex, decryptGuest, encryptField, isMasked, maskedGuest, piiEnabled, getSignature, setSignature } from "./pii.js";

const EDITABLE = ["name", "phone", "email", "id_type", "id_number", "address", "notes", "nationality", "state", "tax_id", "company", "date_of_birth", "gender",
  "passport_no", "passport_issue_place", "passport_issue_date", "passport_expiry", "visa_no", "visa_type", "visa_expiry", "arrived_from", "next_destination",
  "purpose_of_visit", "signature", "tags", "room_prefs"];
const FLAGS = ["vip", "blacklisted"];

export function listGuests(db, { q = "", limit = 50 } = {}) {
  const like = `%${String(q).trim()}%`;
  return db.prepare(
    `SELECT g.id, g.name, g.phone, g.email, g.company, g.nationality, g.vip, g.blacklisted,
       (SELECT COUNT(*) FROM reservations r WHERE r.guest_id = g.id AND r.status IN ('checked_in','checked_out')) stays,
       (SELECT MAX(check_out) FROM reservations r WHERE r.guest_id = g.id AND r.status IN ('checked_in','checked_out')) last_stay
     FROM guests g WHERE g.name != 'Erased guest' AND (? = '%%' OR g.name LIKE ? OR g.phone LIKE ? OR g.email LIKE ? OR g.company LIKE ? OR (g.passport_no NOT LIKE 'pii1:%' AND g.passport_no LIKE ?) OR (? != '' AND g.passport_idx = ?))
     ORDER BY g.name LIMIT ?`).all(like, like, like, like, like, like, blindIndex(db, String(q).trim()), blindIndex(db, String(q).trim()), Math.min(Number(limit) || 50, 200));
}

export function guestProfile(db, id) {
  const guest = db.prepare("SELECT * FROM guests WHERE id = ?").get(id);
  need(guest, "Guest not found", 404, "not_found");
  const stays = db.prepare(
    `SELECT r.id, r.code, r.status, r.check_in, r.check_out, r.rate_per_night, t.name room_type, rm.number room_number,
       (SELECT COALESCE(SUM(CASE WHEN l.kind = 'charge' THEN l.amount + l.tax ELSE 0 END), 0) FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.reservation_id = r.id) billed
     FROM reservations r JOIN room_types t ON t.id = r.room_type_id LEFT JOIN rooms rm ON rm.id = r.room_id WHERE r.guest_id = ? ORDER BY r.check_in DESC`).all(id);
  const done = stays.filter((s) => s.status === "checked_in" || s.status === "checked_out");
  return { guest: maskedGuest(db, guest), stays, summary: { completed_or_current_stays: done.length, total_billed: done.reduce((a, s) => a + s.billed, 0) } };
}

export function updateGuest(db, user, id, fields) {
  need(db.prepare("SELECT 1 FROM guests WHERE id = ?").get(id), "Guest not found", 404, "not_found");
  const sets = [], vals = [];
  for (const k of EDITABLE) if (fields[k] !== undefined) {
    need(typeof fields[k] === "string" && fields[k].length <= (k === "signature" ? 200000 : 500), `${k} is invalid or too long`);
    if (k === "signature") continue; // stored in its own table below
    const v = fields[k].trim?.() ?? fields[k];
    if (SENSITIVE.includes(k) && isMasked(v)) continue; // an untouched masked value means "leave as it is"
    sets.push(`${k} = ?`); vals.push(SENSITIVE.includes(k) ? encryptField(db, k, v) : v);
    if (k === "passport_no") { sets.push("passport_idx = ?"); vals.push(blindIndex(db, v)); }
  }
  for (const k of ["tags", "room_prefs"]) if (fields[k] !== undefined) { sets.push(`${k} = ?`); vals.push(cleanTags(fields[k])); }
  for (const k of FLAGS) if (fields[k] !== undefined) { sets.push(`${k} = ?`); vals.push(fields[k] ? 1 : 0); }
  if (fields.consent === true) { sets.push("consent_at = ?"); vals.push(new Date().toISOString()); recordConsent(db, user, id, { purpose: "data_processing", granted: true, source: user ? "desk" : "online" }); }
  if (fields.signature !== undefined) setSignature(db, id, fields.signature);
  need(sets.length || fields.signature !== undefined, "Nothing to update");
  if (fields.name !== undefined) need(String(fields.name).trim(), "name cannot be empty");
  if (sets.length) db.prepare(`UPDATE guests SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
  audit(db, user?.id, "guest.update", "guest", id, Object.keys(fields).filter((k) => k !== "signature"));
  return guestProfile(db, id).guest;
}

/** Everything held about a guest, for a data-access request. */
export function exportGuestData(db, user, id) {
  const profile = guestProfile(db, id);
  profile.guest = { ...decryptGuest(db, db.prepare("SELECT * FROM guests WHERE id = ?").get(id)), signature: getSignature(db, id) }; // a data-access request gets the real values (audited below)
  delete profile.guest.passport_idx;
  const folios = db.prepare("SELECT f.* FROM folios f WHERE f.guest_id = ? OR f.reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?)").all(id, id)
    .map((f) => ({ ...f, lines: db.prepare("SELECT business_date, dept, description, amount, tax, kind, method FROM folio_lines WHERE folio_id = ?").all(f.id) }));
  const messages = db.prepare("SELECT channel, to_addr, template, status, created_at FROM messages WHERE reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?)").all(id);
  audit(db, user?.id, "guest.export", "guest", id); audit(db, user?.id, "pii.view", "guest", id, { fields: SENSITIVE.filter((f) => profile.guest[f]), purpose: "data-access export" });
  return { exported_at: new Date().toISOString(), ...profile, folios, messages, consents: consentState(db, id) };
}

/**
 * Erase personal data on request or after the retention period. Invoice and ledger rows stay (tax law usually requires
 * keeping them) but lose the link to a named person's contact and identity details.
 */
export function eraseGuest(db, user, id, { reason }) {
  need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required");
  need(db.prepare("SELECT 1 FROM guests WHERE id = ?").get(id), "Guest not found", 404, "not_found");
  need(!db.prepare("SELECT 1 FROM reservations WHERE guest_id = ? AND status IN ('reserved','checked_in')").get(id), "The guest has an upcoming or in-house reservation", 409, "conflict");
  need(!db.prepare("SELECT 1 FROM folios f WHERE f.status = 'open' AND (f.guest_id = ? OR f.reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?))").get(id, id), "The guest has an open folio", 409, "conflict");
  db.prepare(`UPDATE guests SET name = 'Erased guest', phone = '', email = '', id_type = '', id_number = '', address = '', notes = '', nationality = '', tax_id = '', company = '',
    date_of_birth = '', gender = '', passport_no = '', passport_issue_place = '', passport_issue_date = '', passport_expiry = '', visa_no = '', visa_type = '', visa_expiry = '',
    arrived_from = '', next_destination = '', purpose_of_visit = '', signature = '', passport_idx = '', vip = 0 WHERE id = ?`).run(id);
  db.prepare("DELETE FROM guest_signatures WHERE guest_id = ?").run(id);
  db.prepare("UPDATE guest_companions SET name = 'Erased guest', relation = '', age = NULL, nationality = '', id_number = '' WHERE reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?)").run(id);
  db.prepare("UPDATE messages SET to_addr = '', body = '[erased]' WHERE reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?)").run(id);
  audit(db, user?.id, "guest.erase", "guest", id, reason);
  return { id, erased: true };
}

/** Guests whose last departure is older than `days` and who could be erased under a retention policy. */
export function retentionCandidates(db, days) {
  const cutoff = new Date(Date.parse(businessDate(db) + "T00:00:00Z") - days * 86400000).toISOString().slice(0, 10);
  return db.prepare(
    `SELECT g.id, g.name, MAX(r.check_out) last_departure FROM guests g JOIN reservations r ON r.guest_id = g.id
     WHERE g.name != 'Erased guest' GROUP BY g.id
     HAVING MAX(r.check_out) < ? AND SUM(CASE WHEN r.status IN ('reserved','checked_in') THEN 1 ELSE 0 END) = 0 ORDER BY last_departure`).all(cutoff);
}

/** Guests in house, with the registration fields foreign-guest reporting needs. */
export function guestRegister(db, { from, to, foreignOnly = false }) {
  const rows = db.prepare(
    `SELECT r.code, r.check_in, r.check_out, r.checked_in_at, rm.number room, g.name, g.nationality, g.gender, g.date_of_birth, g.address, g.phone, g.email,
       g.id_type, g.id_number, g.passport_no, g.passport_issue_place, g.passport_issue_date, g.passport_expiry, g.visa_no, g.visa_type, g.visa_expiry,
       g.arrived_from, g.next_destination, g.purpose_of_visit
     FROM reservations r JOIN guests g ON g.id = r.guest_id LEFT JOIN rooms rm ON rm.id = r.room_id
     WHERE r.status IN ('checked_in','checked_out') AND r.check_in <= ? AND r.check_out >= ? ORDER BY r.check_in, g.name`).all(to, from);
  const home = (n) => /^(india|indian|in|ind)$/i.test(String(n).trim());
  rows.forEach((r, i) => { rows[i] = decryptGuest(db, r); });
  // everyone recorded as travelling with the guest is a line of their own (Form C lists each foreign national). A companion with no nationality is assumed to share the lead guest's.
  const out = [];
  for (const r of rows) {
    out.push(r);
    for (const c of listCompanions(db, db.prepare("SELECT id FROM reservations WHERE code = ?").get(r.code).id, { full: true })) {
      out.push({ code: r.code, check_in: r.check_in, check_out: r.check_out, checked_in_at: r.checked_in_at, room: r.room, name: c.name, nationality: c.nationality || r.nationality, nationality_assumed: !c.nationality ? "yes" : "",
        id_number: c.id_number, date_of_birth: "", companion_of: r.name, relation: c.relation, age: c.age ?? "", arrived_from: r.arrived_from, next_destination: r.next_destination, purpose_of_visit: r.purpose_of_visit });
    }
  }
  return foreignOnly ? out.filter((r) => r.nationality && !home(r.nationality)) : out;
}
