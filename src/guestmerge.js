// Duplicate guest profiles (#21): find likely duplicates, show why, merge two into one with everything moved and audited.
import { cleanTags } from "./tags.js";
import { audit, need, tx } from "./db.js";
import { blindIndex, getSignature, piiEnabled, setSignature } from "./pii.js";

const digits = (p) => String(p ?? "").replace(/\D/g, "");
const normName = (n) => String(n ?? "").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
const phoneKey = (p) => { const d = digits(p); return d.length >= 7 ? d.slice(-9) : ""; }; // ignores the country prefix

/** Edit distance up to 2; used only when contact details already agree. */
function near(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 2) return false;
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return m[a.length][b.length] <= 2;
}

/** Clusters of profiles that probably are the same person, each with the reasons. Dismissed pairs are left out. */
export function findDuplicates(db) {
  const guests = db.prepare(`SELECT g.id, g.name, g.phone, g.email, g.passport_no, g.passport_idx, g.vip, g.blacklisted,
      (SELECT COUNT(*) FROM reservations r WHERE r.guest_id = g.id) bookings, (SELECT MAX(check_out) FROM reservations r WHERE r.guest_id = g.id) last_stay
    FROM guests g WHERE g.name != 'Erased guest'`).all();
  const dismissed = new Set(db.prepare("SELECT a_id, b_id FROM guest_not_duplicates").all().map((r) => `${r.a_id}:${r.b_id}`));
  const byKey = new Map(); // key -> [guest ids]
  const add = (key, g, reason) => { if (!key) return; const k = reason + "|" + key; (byKey.get(k) ?? byKey.set(k, []).get(k)).push(g); };
  for (const g of guests) {
    add(g.email.trim().toLowerCase(), g, "same email");
    add(phoneKey(g.phone), g, "same phone");
    add(g.passport_idx || (g.passport_no && !g.passport_no.startsWith("pii1:") ? g.passport_no.replace(/\s/g, "").toUpperCase() : ""), g, "same passport");
  }
  const pairs = new Map(); // "a:b" -> reasons
  for (const [k, list] of byKey) {
    const reason = k.split("|")[0];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [a, b] = list[i].id < list[j].id ? [list[i], list[j]] : [list[j], list[i]];
      const key = `${a.id}:${b.id}`; if (dismissed.has(key)) continue;
      // a shared email or phone alone is common (a family, a travel agent); names must at least be similar, unless the passport matches
      if (reason !== "same passport" && !near(normName(a.name), normName(b.name))) continue;
      (pairs.get(key) ?? pairs.set(key, new Set()).get(key)).add(reason);
    }
  }
  // fuzzy: identical names with a matching phone tail or email were caught above; here, same normalized name and nothing else conflicting is NOT enough, so no pure-name matches
  const parent = new Map(); const find = (x) => (parent.get(x) === x || !parent.has(x) ? (parent.set(x, x), x) : (parent.set(x, find(parent.get(x))), parent.get(x)));
  for (const key of pairs.keys()) { const [a, b] = key.split(":").map(Number); parent.set(find(a), find(b)); }
  const byId = new Map(guests.map((g) => [g.id, g])), clusters = new Map();
  for (const key of pairs.keys()) for (const id of key.split(":").map(Number)) { const root = find(id); (clusters.get(root) ?? clusters.set(root, new Set()).get(root)).add(id); }
  return [...clusters.values()].map((ids) => {
    const members = [...ids].map((id) => byId.get(id)).sort((x, y) => y.bookings - x.bookings || x.id - y.id);
    const reasons = new Set(); for (const [key, rs] of pairs) { const [a, b] = key.split(":").map(Number); if (ids.has(a) && ids.has(b)) rs.forEach((r) => reasons.add(r)); }
    return { suggested_keep: members[0].id, reasons: [...reasons], guests: members.map(({ passport_no, passport_idx, ...m }) => m) };
  }).sort((a, b) => b.guests.length - a.guests.length);
}

export function dismissDuplicate(db, user, aId, bId) {
  need(Number.isInteger(aId) && Number.isInteger(bId) && aId !== bId, "Two different guests are required");
  const [a, b] = aId < bId ? [aId, bId] : [bId, aId];
  db.prepare("INSERT OR IGNORE INTO guest_not_duplicates (a_id, b_id, by_user, at) VALUES (?, ?, ?, ?)").run(a, b, user?.id ?? null, new Date().toISOString());
  audit(db, user?.id, "guest.not_duplicate", "guest", a, { other: b });
  return { ok: true };
}

const FILL = ["phone", "email", "id_type", "id_number", "address", "nationality", "state", "tax_id", "company", "date_of_birth", "gender", "passport_no", "passport_idx", "passport_issue_place",
  "passport_issue_date", "passport_expiry", "visa_no", "visa_type", "visa_expiry", "arrived_from", "next_destination", "purpose_of_visit", "consent_at"];

/** Move everything from `mergeId` into `keepId`, fill the kept profile's blanks from the other, then remove the other. */
export function mergeGuests(db, user, keepId, mergeId) {
  return tx(db, () => {
    need(Number.isInteger(keepId) && Number.isInteger(mergeId) && keepId !== mergeId, "Choose two different guests");
    const keep = db.prepare("SELECT * FROM guests WHERE id = ?").get(keepId), gone = db.prepare("SELECT * FROM guests WHERE id = ?").get(mergeId);
    need(keep && gone, "Guest not found", 404, "not_found");
    need(keep.name !== "Erased guest" && gone.name !== "Erased guest", "An erased profile cannot be merged", 409, "erased");
    const filled = [];
    const sets = [], vals = [];
    for (const f of FILL) if (!keep[f] && gone[f]) { sets.push(`${f} = ?`); vals.push(gone[f]); filled.push(f); } // ciphertext is field-bound, not row-bound, so it can be copied as is
    if (gone.vip && !keep.vip) { sets.push("vip = 1"); }
    if (gone.blacklisted && !keep.blacklisted) { sets.push("blacklisted = 1"); } // a do-not-book flag must never be lost in a merge
    const notes = [keep.notes, gone.notes].filter(Boolean).join("\n---\n"); if (notes !== keep.notes) { sets.push("notes = ?"); vals.push(notes.slice(0, 2000)); }
    for (const f of ["tags", "room_prefs"]) { const u = cleanTags([...(keep[f] ? keep[f].split(",") : []), ...(gone[f] ? gone[f].split(",") : [])]); if (u !== keep[f]) { sets.push(`${f} = ?`); vals.push(u); } }
    db.prepare("UPDATE consent_events SET guest_id = ? WHERE guest_id = ?").run(keepId, mergeId);
    if (sets.length) db.prepare(`UPDATE guests SET ${sets.join(", ")} WHERE id = ?`).run(...vals, keepId);
    const res = Number(db.prepare("UPDATE reservations SET guest_id = ? WHERE guest_id = ?").run(keepId, mergeId).changes);
    const fol = Number(db.prepare("UPDATE folios SET guest_id = ? WHERE guest_id = ?").run(keepId, mergeId).changes);
    if (!getSignature(db, keepId) && getSignature(db, mergeId)) setSignature(db, keepId, getSignature(db, mergeId));
    setSignature(db, mergeId, "");
    db.prepare("DELETE FROM guest_not_duplicates WHERE a_id = ? OR b_id = ?").run(mergeId, mergeId);
    db.prepare("DELETE FROM guests WHERE id = ?").run(mergeId);
    db.prepare("INSERT INTO guest_merges (kept_id, merged_id, merged_name, reservations, folios, by_user, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(keepId, mergeId, gone.name, res, fol, user?.id ?? null, new Date().toISOString());
    audit(db, user?.id, "guest.merge", "guest", keepId, { merged_id: mergeId, merged_name: gone.name, reservations: res, folios: fol, filled });
    return { kept: keepId, merged: mergeId, reservations_moved: res, folios_moved: fol, filled };
  });
}
