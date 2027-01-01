// Multi-room bookings (#33): several rooms for the same dates, held, confirmed and refused together. All rooms are created in ONE
// transaction, so either every room is taken or none is, and the availability check of each room sees the rooms already taken for
// the earlier ones (two rooms of the same type need two free rooms). Rooms of one booking share booking_ref.
import { AppError, audit, getSetting, need, setSetting, tx } from "./db.js";
import { cleanTags, tagList } from "./tags.js";
import { connectedPairFree } from "./roomplan.js";
import { cancelReservation, createReservation } from "./stays.js";

export const MAX_ROOMS = 4;

/** rooms: [{ room_type_id, adults?, children?, rate_plan_id? }]. Everything else in `input` (dates, guest, source, hold_minutes, promo_code...) is shared. */
export function createBooking(db, user, input) {
  const rooms = input.rooms;
  need(Array.isArray(rooms) && rooms.length >= 1 && rooms.length <= MAX_ROOMS, `Choose between 1 and ${MAX_ROOMS} rooms`);
  const family = !!input.family;
  if (family) need(rooms.length === 2, "Connecting rooms are booked two at a time");
  return tx(db, () => {
    if (family && !connectedPairFree(db, Number(rooms[0].room_type_id), Number(rooms[1].room_type_id), input.check_in, input.check_out))
      throw new AppError("No pair of connecting rooms of those types is free for these dates. Book without the connecting request, or choose other room types.", 409, "no_connecting");
    const multi = rooms.length > 1;
    let ref = null;
    if (multi) { const n = Number(getSetting(db, "booking_counter") || 0) + 1; setSetting(db, "booking_counter", n); ref = "B" + String(n).padStart(6, "0"); }
    const { rooms: _drop, family: _f, ...shared } = input;
    if (family) shared.prefs = cleanTags([...tagList(cleanTags(input.prefs ?? "")), "family", "connecting"]);
    let guestId = input.guest_id; const out = [];
    for (const rm of rooms) {
      need(rm && typeof rm === "object", "Each room needs a room type");
      const one = createReservation(db, user, { ...shared, ...(rm.adults != null && { adults: rm.adults }), ...(rm.children != null && { children: rm.children }),
        room_type_id: rm.room_type_id, ...(rm.rate_plan_id != null && { rate_plan_id: rm.rate_plan_id }), ...(guestId ? { guest_id: guestId, guest_name: undefined } : {}) });
      guestId ??= db.prepare("SELECT guest_id FROM reservations WHERE id = ?").get(one.id).guest_id;
      out.push(one);
    }
    if (multi) {
      const expiry = db.prepare("SELECT hold_expires_at FROM reservations WHERE id = ?").get(out[0].id).hold_expires_at; // one hold timer for the whole booking
      for (const o of out) db.prepare("UPDATE reservations SET booking_ref = ?, hold_expires_at = ? WHERE id = ?").run(ref, expiry, o.id);
      audit(db, user?.id, "booking.create", "booking", out[0].id, { booking_ref: ref, reservations: out.map((o) => o.code) });
    }
    return { booking_ref: ref, reservations: out };
  });
}

/** The other reservations of the same booking (empty for a single-room booking). */
export function linkedReservations(db, r) {
  if (!r.booking_ref) return [];
  return db.prepare(`SELECT r.id, r.code, r.status, r.check_in, r.check_out, t.name room_type FROM reservations r JOIN room_types t ON t.id = r.room_type_id
    WHERE r.booking_ref = ? AND r.id != ? ORDER BY r.id`).all(r.booking_ref, r.id);
}

/** Cancel every unarrived room of a booking, or only `ids`. Each room is charged by its own frozen terms unless `fee` is given. */
export function cancelBooking(db, user, ref, { ids, fee, reason = "" } = {}) {
  return tx(db, () => {
    const rows = db.prepare("SELECT id, status FROM reservations WHERE booking_ref = ? ORDER BY id").all(ref);
    need(rows.length, "Booking not found", 404, "not_found");
    const chosen = ids ? rows.filter((r) => ids.includes(r.id)) : rows.filter((r) => r.status === "reserved");
    need(chosen.length && (!ids || chosen.length === ids.length), "Choose rooms of this booking", 400);
    const results = chosen.map((r) => cancelReservation(db, user, r.id, { fee, reason }));
    audit(db, user?.id, "booking.cancel", "booking", rows[0].id, { booking_ref: ref, rooms: chosen.map((r) => r.id), reason });
    return { booking_ref: ref, cancelled: results };
  });
}
