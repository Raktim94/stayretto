// Room features, connecting rooms and automatic room assignment (#17).
// Features are tags on a room ("sea_view,king,accessible"); a booking may list preferred tags. Auto-assign gives each unassigned,
// unarrived booking the free room that meets most preferences, then wastes the fewest unrequested features. It never creates a clash.
import { addDays, audit, businessDate, eachNight, getSetting, need, setSetting, tx } from "./db.js";
import { cleanTags, tagList } from "./tags.js";
import { hotelZone, localNow } from "./clock.js";

export { cleanTags };
const oooOn = (r, d) => !!r.ooo_from && r.ooo_from <= d && (!r.ooo_to || d < r.ooo_to);

export function setRoomFeatures(db, user, roomId, features) {
  const room = db.prepare("SELECT id, number, features FROM rooms WHERE id = ?").get(roomId);
  need(room, "Room not found", 404, "not_found");
  const clean = cleanTags(features);
  db.prepare("UPDATE rooms SET features = ? WHERE id = ?").run(clean, roomId);
  audit(db, user?.id, "room.features", "room", roomId, { room: room.number, from: room.features, to: clean });
  return { id: roomId, features: clean };
}

export function connectRooms(db, user, a, b) {
  need(Number.isInteger(a) && Number.isInteger(b) && a !== b, "Choose two different rooms");
  const ra = db.prepare("SELECT id, number FROM rooms WHERE id = ? AND active = 1").get(a), rb = db.prepare("SELECT id, number FROM rooms WHERE id = ? AND active = 1").get(b);
  need(ra && rb, "Room not found", 404, "not_found");
  const [lo, hi] = a < b ? [a, b] : [b, a];
  if (!db.prepare("SELECT 1 FROM room_connections WHERE a_id = ? AND b_id = ?").get(lo, hi)) {
    db.prepare("INSERT INTO room_connections (a_id, b_id) VALUES (?, ?)").run(lo, hi);
    audit(db, user?.id, "room.connect", "room", lo, { a: ra.number, b: rb.number });
  }
  return { a: lo, b: hi };
}
export function disconnectRooms(db, user, a, b) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const info = db.prepare("DELETE FROM room_connections WHERE a_id = ? AND b_id = ?").run(lo, hi);
  need(info.changes === 1, "Those rooms are not connected", 404, "not_found");
  audit(db, user?.id, "room.disconnect", "room", lo, { b: hi });
  return { ok: true };
}
export const roomConnections = (db) => db.prepare("SELECT a.id a_id, b.id b_id, a.number a, b.number b FROM room_connections c JOIN rooms a ON a.id = c.a_id JOIN rooms b ON b.id = c.b_id ORDER BY a.number, b.number").all();

/** Is there at least one pair of connected rooms (one of each wanted type, either way round) that is active, in service, and not held by another stay on any night? Rooms not yet assigned to bookings are not counted against it. */
export function connectedPairFree(db, typeA, typeB, ci, co) {
  const rooms = new Map(db.prepare("SELECT * FROM rooms WHERE active = 1").all().map((r) => [r.id, r]));
  const usable = (r) => r && ![...eachNight(ci, co)].some((d) => oooOn(r, d)) && !roomClash(db, r.id, 0, ci, co).other.length;
  return db.prepare("SELECT a_id, b_id FROM room_connections").all().some(({ a_id, b_id }) => {
    const a = rooms.get(a_id), b = rooms.get(b_id);
    return usable(a) && usable(b) && ((a.room_type_id === typeA && b.room_type_id === typeB) || (a.room_type_id === typeB && b.room_type_id === typeA));
  });
}

/** Bookings whose held room is not free for the given stay (another stay overlaps, or the room is out of order on a night). Used when dates change. */
export function roomClash(db, roomId, selfId, ci, co) {
  const other = db.prepare("SELECT id, code, status FROM reservations WHERE room_id = ? AND id != ? AND status IN ('reserved','checked_in') AND check_in < ? AND check_out > ?").all(roomId, selfId, co, ci);
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId);
  const ooo = [...eachNight(ci, co)].find((d) => oooOn(room, d)) ?? null;
  return { other, ooo, room };
}

/**
 * Assign rooms to unassigned, unarrived bookings arriving from..to (default: the business date).
 * dryRun reports what would happen. Returns { assigned: [{id, code, guest, room, matched, missed}], unassigned: [{id, code, guest, reason}] }.
 */
export function autoAssign(db, user, { from, to, dryRun = false } = {}) {
  return tx(db, () => {
    const today = businessDate(db);
    from = from ?? today; to = to ?? from;
    const bookings = db.prepare(
      `SELECT r.id, r.code, r.room_type_id, r.check_in, r.check_out, r.prefs, r.booking_ref, g.name guest, g.vip FROM reservations r JOIN guests g ON g.id = r.guest_id
       WHERE r.status = 'reserved' AND r.room_id IS NULL AND r.hold_expires_at IS NULL AND r.check_in >= ? AND r.check_in <= ? ORDER BY g.vip DESC, r.check_in, r.id`).all(from, to);
    const rooms = db.prepare("SELECT * FROM rooms WHERE active = 1 ORDER BY number").all();
    const stays = db.prepare("SELECT room_id, check_in, check_out FROM reservations WHERE room_id IS NOT NULL AND status IN ('reserved','checked_in')").all();
    const taken = new Map(); for (const s of stays) { if (!taken.has(s.room_id)) taken.set(s.room_id, []); taken.get(s.room_id).push([s.check_in, s.check_out]); }
    const connected = new Set(db.prepare("SELECT a_id, b_id FROM room_connections").all().flatMap((c) => [c.a_id, c.b_id]));
    const busy = new Map(db.prepare("SELECT room_id FROM reservations WHERE status = 'checked_in' AND room_id IS NOT NULL").all().map((r) => [r.room_id, true]));
    const free = (room, b) => !(taken.get(room.id) ?? []).some(([ci, co]) => ci < b.check_out && co > b.check_in) && ![...eachNight(b.check_in, b.check_out)].some((d) => oooOn(room, d))
      && !(b.check_in <= today && busy.get(room.id));
    const assigned = [], unassigned = [];
    // two rooms booked together as a family ("family" preference, same booking reference) go into a connected pair if one is free
    const byRef = new Map();
    for (const b of bookings) if (b.booking_ref && tagList(b.prefs).includes("family")) (byRef.get(b.booking_ref) ?? byRef.set(b.booking_ref, []).get(b.booking_ref)).push(b);
    const paired = new Set();
    for (const [, pair] of byRef) {
      if (pair.length !== 2) continue;
      const [x, y] = pair;
      const fits = (room, b) => room.room_type_id === b.room_type_id && free(room, b);
      let hit = null;
      for (const c of db.prepare("SELECT a_id, b_id FROM room_connections").all()) {
        const a = rooms.find((r) => r.id === c.a_id), b2 = rooms.find((r) => r.id === c.b_id); if (!a || !b2) continue;
        if (fits(a, x) && fits(b2, y)) { hit = [a, b2]; break; }
        if (fits(b2, x) && fits(a, y)) { hit = [b2, a]; break; }
      }
      if (!hit) continue; // falls back to ordinary assignment below, and the result says the family could not be kept together
      pair.forEach((b, i) => {
        (taken.get(hit[i].id) ?? taken.set(hit[i].id, []).get(hit[i].id)).push([b.check_in, b.check_out]);
        if (!dryRun) db.prepare("UPDATE reservations SET room_id = ? WHERE id = ?").run(hit[i].id, b.id);
        assigned.push({ id: b.id, code: b.code, guest: b.guest, room: hit[i].number, room_id: hit[i].id, matched: ["family"], missed: [] }); paired.add(b.id);
      });
    }
    for (const b of bookings) {
      if (paired.has(b.id)) continue;
      const wanted = tagList(b.prefs);
      let best = null;
      for (const room of rooms) {
        if (room.room_type_id !== b.room_type_id || !free(room, b)) continue;
        const have = new Set([...tagList(room.features), ...(connected.has(room.id) ? ["connecting"] : [])]);
        const matched = wanted.filter((t) => have.has(t)), extra = [...have].filter((t) => !wanted.includes(t)).length;
        const ready = b.check_in > today || room.hk_status !== "dirty";
        const score = matched.length * 1000 - extra * 10 - (ready ? 0 : 500);
        if (!best || score > best.score) best = { room, score, matched, missed: wanted.filter((t) => !have.has(t)) };
      }
      if (wanted.includes("family") && best) best.missed = [...best.missed.filter((t) => t !== "family"), "family"]; // no connected pair was free: the rooms are not together
      if (!best) { unassigned.push({ id: b.id, code: b.code, guest: b.guest, reason: "No free room of this type for the whole stay" }); continue; }
      (taken.get(best.room.id) ?? taken.set(best.room.id, []).get(best.room.id)).push([b.check_in, b.check_out]);
      if (!dryRun) db.prepare("UPDATE reservations SET room_id = ? WHERE id = ?").run(best.room.id, b.id);
      assigned.push({ id: b.id, code: b.code, guest: b.guest, room: best.room.number, room_id: best.room.id, matched: best.matched, missed: best.missed });
    }
    if (!dryRun && (assigned.length || unassigned.length)) audit(db, user?.id, "room.auto_assign", "reservation", "", { from, to, assigned: assigned.map((a) => `${a.code}:${a.room}`), unassigned: unassigned.length });
    return { from, to, dry_run: dryRun, assigned, unassigned };
  });
}

/** Scheduled run (default 06:00 on the hotel clock, once per day, only when auto_assign_enabled = 1). */
export function autoAssignTick(db, now = new Date()) {
  if (getSetting(db, "auto_assign_enabled") !== "1") return { ran: false, reason: "disabled" };
  const local = localNow(hotelZone(db), now);
  const at = /^([01]\d|2[0-3]):[0-5]\d$/.test(getSetting(db, "auto_assign_time") ?? "") ? getSetting(db, "auto_assign_time") : "06:00";
  if (local.time < at || getSetting(db, "auto_assign_last") === local.date) return { ran: false, reason: "not due" };
  setSetting(db, "auto_assign_last", local.date);
  return { ran: true, ...autoAssign(db, null, {}) };
}
void addDays;
