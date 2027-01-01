// Read models for the staff UI: the live dashboard, the rooms-by-dates calendar (tape chart) and global search,
// plus room pre-assignment (a reservation may hold a specific room before arrival).
import { recentLockouts } from "./alerts.js";
import { backupHealth } from "./backup.js";
import { pendingCount } from "./approvals.js";
import { piiStatus } from "./pii.js";
import { AppError, addDays, audit, businessDate, eachNight, getSetting, isDate, need, nightsBetween, tx } from "./db.js";
import { folioBalance } from "./billing.js";
import { roomTypeAvailability } from "./stays.js";
import { can } from "./auth.js";
import { channexHealth } from "./channels/channex.js";
import { overdueBookings } from "./schedule.js";

const oooOn = (r, d) => !!r.ooo_from && r.ooo_from <= d && (!r.ooo_to || d < r.ooo_to);

/** One screen answering "what needs doing now?": arrivals, departures, room readiness, money taken, alerts, next 14 days. */
export function dashboard(db, user) {
  const today = businessDate(db);
  const money = can(user, "folio.read");
  const rooms = db.prepare(
    `SELECT rm.id, rm.number, rm.hk_status, rm.ooo_from, rm.ooo_to, rm.dnd, rm.room_type_id, t.name type,
       (SELECT r.id FROM reservations r WHERE r.room_id = rm.id AND r.status = 'checked_in') occupant_id
     FROM rooms rm JOIN room_types t ON t.id = rm.room_type_id WHERE rm.active = 1 ORDER BY rm.number`).all();
  const state = (r) => (oooOn(r, today) ? "out_of_order" : r.occupant_id ? (r.hk_status === "dirty" ? "occupied_dirty" : "occupied") : r.hk_status === "dirty" ? "vacant_dirty" : "vacant_clean");
  const counts = { vacant_clean: 0, vacant_dirty: 0, occupied: 0, occupied_dirty: 0, out_of_order: 0 };
  const board = rooms.map((r) => { const s = state(r); counts[s]++; return { id: r.id, number: r.number, type: r.type, state: s, dnd: !!r.dnd }; });
  const sellable = rooms.length - counts.out_of_order;
  const occupied = counts.occupied + counts.occupied_dirty;

  const stay = (r) => ({ id: r.id, code: r.code, guest: r.guest_name, vip: !!r.vip, flagged: !!r.blacklisted, type: r.room_type, room_id: r.room_id, room: r.room_number, check_in: r.check_in, check_out: r.check_out,
    nights: nightsBetween(r.check_in, r.check_out), adults: r.adults, children: r.children, source: r.source, precheckin: !!r.precheckin_at, phone: r.phone, notes: r.notes,
    balance: money ? folioBalance(db, r.folio_id) : null, folio_id: r.folio_id });
  const SEL = `SELECT r.*, g.name guest_name, g.vip, g.blacklisted, g.phone, t.name room_type, rm.number room_number,
      (SELECT id FROM folios WHERE reservation_id = r.id ORDER BY id LIMIT 1) folio_id
    FROM reservations r JOIN guests g ON g.id = r.guest_id JOIN room_types t ON t.id = r.room_type_id LEFT JOIN rooms rm ON rm.id = r.room_id`;
  const arrivals = db.prepare(`${SEL} WHERE r.status = 'reserved' AND r.check_in <= ? AND r.check_out > ? ORDER BY r.check_in, g.name`).all(today, today).map(stay);
  const departures = db.prepare(`${SEL} WHERE r.status = 'checked_in' AND r.check_out <= ? ORDER BY g.name`).all(today).map(stay);
  const inHouse = db.prepare("SELECT COUNT(*) c, COALESCE(SUM(adults + children), 0) pax FROM reservations WHERE status = 'checked_in'").get();
  const checkedInToday = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'checked_in' AND check_in = ?").get(today).c;
  const arrivedToday = db.prepare("SELECT COUNT(*) c FROM reservations WHERE check_in = ? AND status IN ('checked_in','checked_out')").get(today).c;
  const dueIn = db.prepare("SELECT COUNT(*) c FROM reservations WHERE check_in = ? AND status IN ('reserved','checked_in','checked_out')").get(today).c;
  const dueOut = db.prepare("SELECT COUNT(*) c FROM reservations WHERE check_out = ? AND status IN ('checked_in','checked_out')").get(today).c;
  const leftToday = db.prepare("SELECT COUNT(*) c FROM reservations WHERE check_out = ? AND status = 'checked_out'").get(today).c;

  // next 14 nights: sold rooms against sellable rooms
  const horizon = [];
  const res14 = db.prepare("SELECT check_in, check_out FROM reservations WHERE status IN ('reserved','checked_in') AND (hold_expires_at IS NULL OR hold_expires_at > ?) AND check_in < ? AND check_out > ?").all(new Date().toISOString(), addDays(today, 14), today);
  for (const d of eachNight(today, addDays(today, 14))) {
    const sold = res14.filter((r) => r.check_in <= d && d < r.check_out).length;
    const out = rooms.filter((r) => oooOn(r, d)).length;
    horizon.push({ date: d, sold, sellable: rooms.length - out, pct: rooms.length - out > 0 ? Math.round((sold * 100) / (rooms.length - out)) : 0 });
  }

  let revenue = null;
  if (money) {
    const byDept = db.prepare("SELECT dept, COALESCE(SUM(amount),0) revenue FROM folio_lines WHERE kind = 'charge' AND business_date = ? GROUP BY dept ORDER BY 2 DESC").all(today);
    const pay = db.prepare("SELECT method, COALESCE(SUM(amount),0) total FROM folio_lines WHERE kind = 'payment' AND business_date = ? GROUP BY method").all(today);
    const room = byDept.find((d) => d.dept === "room")?.revenue ?? 0;
    revenue = { by_department: byDept, total: byDept.reduce((a, d) => a + d.revenue, 0), payments: pay, adr: occupied ? Math.round(room / occupied) : 0, revpar: sellable ? Math.round(room / sellable) : 0 };
  }

  const alerts = [];
  const add = (level, text, tab, sub) => alerts.push({ level, text, tab, sub: sub ?? null });
  const lateArrivals = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'reserved' AND check_in < ?").get(today).c;
  if (lateArrivals) add("warn", `${lateArrivals} booking${lateArrivals > 1 ? "s" : ""} from earlier days never arrived. Check in, move or mark no-show.`, "desk");
  const overstay = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'checked_in' AND check_out < ?").get(today).c;
  if (overstay) add("bad", `${overstay} guest${overstay > 1 ? "s are" : " is"} past the check-out date. Extend the stay or check out.`, "desk");
  const needRoom = arrivals.filter((a) => !a.room_id);
  const readyByType = new Map();
  for (const r of board) if (r.state === "vacant_clean") readyByType.set(r.type, (readyByType.get(r.type) ?? 0) + 1);
  const short = [...new Set(needRoom.map((a) => a.type))].filter((t) => (readyByType.get(t) ?? 0) < needRoom.filter((a) => a.type === t).length);
  if (short.length) add("warn", `Not enough clean rooms ready for today's arrivals (${short.join(", ")}). Push housekeeping.`, "rooms");
  if (counts.vacant_dirty) add("info", `${counts.vacant_dirty} vacant room${counts.vacant_dirty > 1 ? "s" : ""} still dirty.`, "rooms");
  if (money) {
    const owing = departures.filter((d) => d.balance > 0).length;
    if (owing) add("warn", `${owing} departure${owing > 1 ? "s have" : " has"} an unpaid balance.`, "desk");
  }
  const openOrders = db.prepare("SELECT COUNT(*) c FROM orders WHERE status = 'open'").get().c;
  if (openOrders) add("info", `${openOrders} restaurant order${openOrders > 1 ? "s" : ""} still open. They block night audit.`, "restaurant");
  if (getSetting(db, "require_shift") === "1" && can(user, "folio") && !db.prepare("SELECT 1 FROM cashier_shifts WHERE closed_at IS NULL AND user_id = ?").get(user.id)) add("warn", "No cashier shift is open for you. Payments will be refused.", "desk");
  if (can(user, "channels")) {
    const ch = channexHealth(db);
    if (ch.enabled && !ch.ok) {
      const bookings = ch.issues.filter((i) => i.kind === "booking").length;
      add("bad", `Channel manager (Channex): ${ch.fail_count ? `updates are failing (${ch.last_error ?? "see Channels"}). ` : ""}${bookings ? `${bookings} channel booking${bookings > 1 ? "s" : ""} could not be imported. ` : ""}${!ch.fail_count && !bookings ? "Check the issues listed on the Channels screen. " : ""}Rooms may be sold twice until this is fixed.`.trim(), "channels", "cm");
    }
  }
  if (can(user, "folio.read")) {
    const late = db.prepare("SELECT COUNT(*) c FROM payment_requests WHERE unposted = 1 AND resolved_at IS NULL").get().c;
    if (late) add("bad", `${late} card payment${late > 1 ? "s" : ""} arrived after the bill was closed. The money is at the card processor but not on any bill: refund it or credit the guest, then mark it handled.`, "desk");
  }
  if (can(user, "folio.read")) { const n = overdueBookings(db); if (n) add("warn", `${n} booking${n > 1 ? "s have" : " has"} a payment instalment overdue.`, "desk"); }
  const failedMsg = db.prepare("SELECT COUNT(*) c FROM messages WHERE status = 'failed'").get()?.c ?? 0;
  if (failedMsg && can(user, "messages")) add("warn", `${failedMsg} guest message${failedMsg > 1 ? "s" : ""} failed to send.`, "channels");
  if (can(user, "audit") && getSetting(db, "audit_chain_broken_at")) add("bad", `The audit log failed its tamper check at entry ${getSetting(db, "audit_chain_broken_at")}. Records may have been altered.`, "setup");
  if (can(user, "setup") || user?.role === "owner") {
    const bh = backupHealth(db);
    if (bh.status === "not_configured") add("info", "Automatic backups are not set up (BACKUP_DIR). Without them one disk failure loses the hotel's data.", "setup");
    else if (bh.status === "never") add("warn", "No verified backup has completed yet.", "setup");
    else if (bh.status === "stale") add("bad", bh.last_error ? `The last backup failed: ${bh.last_error.slice(0, 120)}` : `The last good backup was ${bh.hours_since} hours ago.`, "setup");
    if (bh.status !== "not_configured" && bh.offsite_error) add("warn", `Off-site backup copy failed: ${bh.offsite_error.slice(0, 120)}`, "setup");
  }
  if (getSetting(db, "auto_audit_enabled") === "1" && getSetting(db, "auto_audit_last_error") && can(user, "night_audit")) add("bad", `Automatic night audit is waiting: ${getSetting(db, "auto_audit_last_error").slice(0, 160)}`, "desk");
  if (can(user, "approve")) { const n = pendingCount(db); if (n) add("warn", `${n} request${n > 1 ? "s are" : " is"} waiting for your approval.`, "desk"); }
  if (user?.role === "owner") {
    const locks = recentLockouts(db); if (locks) add("warn", `${locks} sign-in lockout${locks > 1 ? "s" : ""} in the last 24 hours after repeated wrong passwords. Check the audit log.`, "setup");
    const ps = piiStatus(db);
    if (!ps.enabled && ps.fields_stored) add("warn", `${ps.fields_stored} guest ID fields are stored unencrypted. Set PII_KEY on the server and run "node src/cli.js pii-encrypt".`, "setup");
    else if (ps.enabled && ps.fields_unencrypted) add("warn", `${ps.fields_unencrypted} guest ID fields are still unencrypted. Run "node src/cli.js pii-encrypt".`, "setup");
  }
  const over = horizon.find((h) => h.sold > h.sellable);
  if (over) add("bad", `More rooms sold than usable on ${over.date}. Move or cancel a booking.`, "calendar");
  const hkOpen = db.prepare("SELECT COUNT(*) c FROM work_orders WHERE status IN ('open','in_progress') AND priority IN ('urgent','high')").get().c;
  if (hkOpen && can(user, "ops")) add("warn", `${hkOpen} urgent or high-priority maintenance order${hkOpen > 1 ? "s" : ""} open.`, "rooms", "maintenance");

  return {
    business_date: today,
    kpis: { occupancy_pct: sellable ? Math.round((occupied * 100) / sellable) : 0, occupied, sellable, total_rooms: rooms.length, in_house: inHouse.c, guests_in_house: inHouse.pax,
      arrivals_due: dueIn, arrivals_done: arrivedToday, departures_due: dueOut, departures_done: leftToday, checked_in_today: checkedInToday },
    room_counts: counts, rooms: board, arrivals, departures, horizon, revenue, alerts,
  };
}

/** Rooms by dates. Each room has the stays/blocks that touch the window; stays without a room are returned per room type. */
export function tapeChart(db, from, days = 14) {
  const today = businessDate(db);
  from = isDate(from) ? from : today;
  days = Math.min(Math.max(Number(days) || 14, 3), 45);
  const to = addDays(from, days);
  const dates = [...eachNight(from, to)];
  const rooms = db.prepare(
    `SELECT rm.id, rm.number, rm.floor, rm.features, rm.hk_status, rm.ooo_from, rm.ooo_to, rm.ooo_reason, t.id room_type_id, t.name type, t.color
     FROM rooms rm JOIN room_types t ON t.id = rm.room_type_id WHERE rm.active = 1 ORDER BY t.base_rate, rm.number`).all();
  const stays = db.prepare(
    `SELECT r.id, r.code, r.status, r.check_in, r.check_out, r.room_id, r.room_type_id, r.source, r.adults, r.children, r.prefs, g.name guest, g.vip,
       (SELECT id FROM folios WHERE reservation_id = r.id ORDER BY id LIMIT 1) folio_id
     FROM reservations r JOIN guests g ON g.id = r.guest_id
     WHERE r.status IN ('reserved','checked_in') AND r.check_in < ? AND r.check_out > ? ORDER BY r.check_in, r.id`).all(to, from);
  const bar = (s) => ({ id: s.id, code: s.code, guest: s.guest, vip: !!s.vip, status: s.status, check_in: s.check_in, check_out: s.check_out, source: s.source, pax: s.adults + s.children, room_id: s.room_id, room_type_id: s.room_type_id, folio_id: s.folio_id, prefs: s.prefs ?? "",
    nights: nightsBetween(s.check_in, s.check_out) });
  const types = db.prepare("SELECT id, name, color FROM room_types ORDER BY base_rate").all().map((t) => {
    const av = roomTypeAvailability(db, t.id, from, to).nights;
    return { ...t, availability: av.map((n) => n.margin), rooms: rooms.filter((r) => r.room_type_id === t.id).length };
  });
  return {
    from, to, days, dates, today, types,
    connections: db.prepare("SELECT a_id, b_id FROM room_connections").all(),
    rooms: rooms.map((r) => ({ id: r.id, number: r.number, floor: r.floor, features: r.features, hk: r.hk_status, room_type_id: r.room_type_id, type: r.type, color: r.color,
      ooo: r.ooo_from && r.ooo_from < to && (!r.ooo_to || r.ooo_to > from) ? { from: r.ooo_from, to: r.ooo_to, reason: r.ooo_reason } : null,
      stays: stays.filter((s) => s.room_id === r.id).map(bar) })),
    unassigned: types.map((t) => ({ room_type_id: t.id, type: t.name, stays: stays.filter((s) => !s.room_id && s.room_type_id === t.id).map(bar) })).filter((u) => u.stays.length),
    external: db.prepare("SELECT room_type_id, start_date, end_date, source FROM external_blocks WHERE start_date < ? AND end_date > ?").all(to, from),
  };
}

/** Hold (or release) a specific room for an unarrived reservation. Same room type, no overlap with another stay or an out-of-order spell. */
export function assignRoom(db, user, id, roomId) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
    need(r, "Reservation not found", 404, "not_found");
    need(r.status === "reserved", "Only unarrived reservations can be pre-assigned; use a room move for in-house guests", 409, "conflict");
    if (roomId === null || roomId === undefined) {
      db.prepare("UPDATE reservations SET room_id = NULL WHERE id = ?").run(id);
      audit(db, user?.id, "reservation.unassign_room", "reservation", id);
      return { id, room_id: null };
    }
    const room = db.prepare("SELECT * FROM rooms WHERE id = ? AND active = 1").get(roomId);
    need(room, "Room not found", 404, "not_found");
    need(room.room_type_id === r.room_type_id, `Room ${room.number} is a different room type. Change the booking's room type first.`, 409, "wrong_type");
    const clash = db.prepare("SELECT code FROM reservations WHERE room_id = ? AND id != ? AND status IN ('reserved','checked_in') AND check_in < ? AND check_out > ?").get(roomId, id, r.check_out, r.check_in);
    need(!clash, `Room ${room.number} is already held by ${clash?.code} on those nights`, 409, "room_taken");
    for (const d of eachNight(r.check_in, r.check_out)) need(!oooOn(room, d), `Room ${room.number} is out of order on ${d}`, 409, "room_not_ready");
    db.prepare("UPDATE reservations SET room_id = ? WHERE id = ?").run(roomId, id);
    audit(db, user?.id, "reservation.assign_room", "reservation", id, { room: room.number });
    return { id, room_id: roomId, room: room.number };
  });
}

/** Find a booking, guest or room from a few typed characters. */
export function globalSearch(db, q, user) {
  q = String(q ?? "").trim();
  if (q.length < 2) return { reservations: [], guests: [], rooms: [] };
  const like = `%${q.replace(/[%_\\]/g, (c) => "\\" + c)}%`;
  const reservations = db.prepare(
    `SELECT r.id, r.code, r.status, r.check_in, r.check_out, g.name guest, rm.number room FROM reservations r JOIN guests g ON g.id = r.guest_id LEFT JOIN rooms rm ON rm.id = r.room_id
     WHERE r.code LIKE ? ESCAPE '\\' OR g.name LIKE ? ESCAPE '\\' OR g.phone LIKE ? ESCAPE '\\' OR g.email LIKE ? ESCAPE '\\' OR r.external_ref LIKE ? ESCAPE '\\'
     ORDER BY CASE r.status WHEN 'checked_in' THEN 0 WHEN 'reserved' THEN 1 ELSE 2 END, r.check_in DESC LIMIT 8`).all(like, like, like, like, like);
  const guests = can(user, "guests")
    ? db.prepare("SELECT id, name, phone, email, company, vip FROM guests WHERE name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR company LIKE ? ESCAPE '\\' ORDER BY name LIMIT 6").all(like, like, like, like) : [];
  const rooms = db.prepare("SELECT rm.id, rm.number, t.name type FROM rooms rm JOIN room_types t ON t.id = rm.room_type_id WHERE rm.active = 1 AND rm.number LIKE ? ESCAPE '\\' ORDER BY rm.number LIMIT 5").all(like);
  return { reservations, guests, rooms };
}
