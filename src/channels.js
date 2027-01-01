// Distribution surface. Nothing here talks to Booking.com or any OTA directly: OTAs require a certified connectivity partner.
// What this module provides is the integration surface such a partner (a channel manager) needs:
//   1. iCal export/import   - interim calendar sync, availability only, with the lag every iCal sync has.
//   2. Outbound feed        - a queue of availability/rate/restriction updates, POSTed (HMAC-signed) to a configured URL.
//   3. Inbound endpoint     - signed reservation create/modify/cancel from the channel manager, idempotent by external reference.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { checkUrlSyntax, safeFetch } from "./safefetch.js";
import { AppError, addDays, audit, businessDate, eachNight, getSetting, int, isDate, need, tx } from "./db.js";
import { rateGrid } from "./pricing.js";
import { cancelReservation, createReservation, getReservation, modifyReservation, roomTypeAvailability } from "./stays.js";

// ---------- iCal ----------
const icalDate = (d) => d.replaceAll("-", "");
const fold = (line) => line.length <= 73 ? line : line.match(/.{1,73}/g).join("\r\n ");

/** Public export feed for a room type: one all-day event for each run of fully sold-out nights. */
export function exportIcal(db, token) {
  const feed = db.prepare("SELECT f.*, t.name type_name FROM ical_feeds f JOIN room_types t ON t.id = f.room_type_id WHERE f.token = ? AND f.direction = 'export'").get(token);
  need(feed, "Feed not found", 404, "not_found");
  const from = businessDate(db), to = addDays(from, 365);
  const av = roomTypeAvailability(db, feed.room_type_id, from, to).nights;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NodeDR Hotel//Availability//EN", "CALSCALE:GREGORIAN", `X-WR-CALNAME:${feed.type_name} availability`];
  let start = null;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const flush = (end) => {
    if (!start) return;
    lines.push("BEGIN:VEVENT", `UID:${feed.id}-${start}@nodedr-hotel`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${icalDate(start)}`, `DTEND;VALUE=DATE:${icalDate(end)}`, "SUMMARY:Not available", "END:VEVENT");
    start = null;
  };
  for (const n of av) { if (n.available < 1) start ??= n.date; else flush(n.date); }
  flush(to);
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

export function parseIcal(text) {
  const unfolded = String(text).replace(/\r?\n[ \t]/g, "");
  const events = [];
  for (const block of unfolded.split("BEGIN:VEVENT").slice(1)) {
    const body = block.split("END:VEVENT")[0];
    const get = (k) => body.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith(k + ":") || l.startsWith(k + ";"))?.split(":").slice(1).join(":");
    const norm = (v) => v && /^\d{8}/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : null;
    const start = norm(get("DTSTART")), end = norm(get("DTEND")) ?? (start ? addDays(start, 1) : null), uid = get("UID");
    if (start && end && end > start && uid && !/cancel/i.test(get("STATUS") ?? "")) events.push({ uid, start, end });
  }
  return events;
}

export function addIcalFeed(db, user, { room_type_id, name, direction, url = "" }) {
  need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(room_type_id), "Room type not found", 404, "not_found");
  need(["export", "import"].includes(direction), "direction: export | import");
  need(typeof name === "string" && name.trim(), "name is required");
  if (direction === "import") { need(url, "A calendar URL (https://...) is required for an import feed"); checkUrlSyntax(url, "Calendar URL"); }
  const token = direction === "export" ? randomBytes(24).toString("hex") : null;
  const id = Number(db.prepare("INSERT INTO ical_feeds (room_type_id, name, direction, url, token) VALUES (?, ?, ?, ?, ?)").run(room_type_id, name.trim(), direction, url, token).lastInsertRowid);
  audit(db, user?.id, "ical.add", "ical_feed", id, { direction, name });
  return { id, token };
}

/** Apply a parsed import: blocks one room of the type for each event and removes blocks that disappeared upstream. */
export function applyIcalImport(db, feed, events) {
  return tx(db, () => {
    const source = `ical:${feed.id}`;
    const seen = new Set();
    let added = 0;
    for (const e of events) {
      seen.add(e.uid);
      const r = db.prepare("INSERT INTO external_blocks (room_type_id, source, uid, start_date, end_date) VALUES (?, ?, ?, ?, ?) ON CONFLICT(source, uid) DO UPDATE SET start_date = excluded.start_date, end_date = excluded.end_date, room_type_id = excluded.room_type_id").run(feed.room_type_id, source, e.uid, e.start, e.end);
      added += r.changes ? 1 : 0;
    }
    let removed = 0;
    for (const row of db.prepare("SELECT id, uid FROM external_blocks WHERE source = ?").all(source)) if (!seen.has(row.uid)) { db.prepare("DELETE FROM external_blocks WHERE id = ?").run(row.id); removed++; }
    db.prepare("UPDATE ical_feeds SET last_sync = ?, last_error = '' WHERE id = ?").run(new Date().toISOString(), feed.id);
    return { events: events.length, upserted: added, removed };
  });
}

export async function syncIcalFeeds(db, fetchImpl = safeFetch) {
  const results = [];
  for (const feed of db.prepare("SELECT * FROM ical_feeds WHERE direction = 'import'").all()) {
    try {
      const res = await fetchImpl(feed.url, { headers: { "user-agent": "NodeDR-Hotel-iCal/0.2" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      need(text.includes("BEGIN:VCALENDAR"), "Response is not an iCal calendar");
      results.push({ feed: feed.name, ...applyIcalImport(db, feed, parseIcal(text)) });
    } catch (err) {
      db.prepare("UPDATE ical_feeds SET last_error = ? WHERE id = ?").run(String(err.message).slice(0, 200), feed.id);
      results.push({ feed: feed.name, error: err.message });
    }
  }
  return results;
}

// ---------- outbound feed ----------
export function queueAvailabilityUpdate(db, from, to) {
  const rows = db.prepare("SELECT id, name FROM room_types").all().map((t) => ({
    room_type_id: t.id, room_type: t.name, nights: roomTypeAvailability(db, t.id, from, to).nights.map((n) => ({ date: n.date, available: n.available })) }));
  db.prepare("INSERT INTO channel_outbox (kind, payload, created_at) VALUES ('availability', ?, ?)").run(JSON.stringify({ from, to, room_types: rows }), new Date().toISOString());
}

/**
 * Rates and restrictions for the next year as one full snapshot (kind "rates"): per room type, per day: the rate, availability, min/max stay, closed to arrival/departure, stop sell,
 * plus the room type's extra-guest settings. A newer snapshot replaces any still-queued one. Queued only when a channel endpoint is configured.
 */
export function queueRateUpdate(db, from = businessDate(db), days = 365) {
  if (!getSetting(db, "channel_webhook_url")) return false;
  const payload = ratesSnapshot(db, from, days);
  db.prepare("DELETE FROM channel_outbox WHERE kind = 'rates' AND status = 'queued'").run();
  db.prepare("INSERT INTO channel_outbox (kind, payload, created_at) VALUES ('rates', ?, ?)").run(JSON.stringify(payload), new Date().toISOString());
  return true;
}

/** Rates, availability and restrictions per room type and day. Shared by the signed outbound feed and the metasearch feed. */
export function ratesSnapshot(db, from = businessDate(db), days = 365) {
  const to = addDays(from, days);
  const types = new Map();
  for (let start = from; start < to; start = addDays(start, 62)) {
    const g = rateGrid(db, start, Math.min(62, Math.round((Date.parse(to) - Date.parse(start)) / 864e5)));
    for (const t of g.types) {
      const e = types.get(t.room_type_id) ?? { room_type_id: t.room_type_id, room_type: t.name, nights: [] }; types.set(t.room_type_id, e);
      const av = roomTypeAvailability(db, t.room_type_id, start, addDays(start, g.days)).nights;
      t.days.forEach((d, i) => e.nights.push({ date: d.date, rate: d.rate, available: av[i]?.available ?? 0, min_los: d.min_los, max_los: d.max_los, cta: d.cta, ctd: d.ctd, stop_sell: d.stop_sell }));
    }
  }
  const occ = Object.fromEntries(db.prepare("SELECT id, included_adults, included_children, extra_adult_rate, extra_child_rate FROM room_types").all().map((r) => [r.id, r]));
  return { from, to, currency: getSetting(db, "currency"), room_types: [...types.values()].map((t) => ({ ...t, included_adults: occ[t.room_type_id].included_adults, included_children: occ[t.room_type_id].included_children, extra_adult_rate: occ[t.room_type_id].extra_adult_rate, extra_child_rate: occ[t.room_type_id].extra_child_rate })) };
}

export async function flushOutbox(db, fetchImpl = safeFetch) {
  const url = getSetting(db, "channel_webhook_url"), secret = getSetting(db, "channel_inbound_secret");
  if (!url) return { sent: 0, skipped: "channel_webhook_url is not set" };
  let sent = 0, failed = 0;
  for (const row of db.prepare("SELECT * FROM channel_outbox WHERE status = 'queued' AND attempts < 5 ORDER BY id LIMIT 50").all()) {
    const body = JSON.stringify({ id: row.id, kind: row.kind, created_at: row.created_at, data: JSON.parse(row.payload) });
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "x-signature": createHmac("sha256", secret).update(body).digest("hex") }, body });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      db.prepare("UPDATE channel_outbox SET status = 'sent', attempts = attempts + 1 WHERE id = ?").run(row.id); sent++;
    } catch (err) {
      db.prepare("UPDATE channel_outbox SET attempts = attempts + 1, error = ?, status = CASE WHEN attempts + 1 >= 5 THEN 'failed' ELSE 'queued' END WHERE id = ?").run(String(err.message).slice(0, 200), row.id); failed++;
    }
  }
  return { sent, failed };
}

// ---------- inbound from a channel manager ----------
function verify(db, rawBody, sigHex) {
  const secret = getSetting(db, "channel_inbound_secret");
  need(secret, "Channel inbound endpoint is not configured", 503, "not_configured");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(String(sigHex ?? ""), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AppError("Invalid signature", 401, "bad_signature");
}

/**
 * Body: { action: 'create'|'modify'|'cancel', external_ref, source, room_type_id, check_in, check_out, adults, children,
 *         guest_name, email, phone, rate_per_night, notes }. Idempotent: replaying a create returns the existing booking.
 */
export function handleChannelReservation(db, rawBody, sigHex) {
  verify(db, rawBody, sigHex);
  let b;
  try { b = JSON.parse(rawBody); } catch { throw new AppError("Body must be JSON"); }
  return applyChannelReservation(db, b);
}

/** The create / modify / cancel rules for a booking that came from a channel (already authenticated by the caller). Used by the signed webhook and by provider adapters. */
export function applyChannelReservation(db, b) {
  need(typeof b.external_ref === "string" && b.external_ref, "external_ref is required");
  return tx(db, () => {
    const existing = db.prepare("SELECT id FROM reservations WHERE external_ref = ?").get(b.external_ref);
    const actor = { id: null, role: "owner" };
    if (b.action === "create") {
      if (existing) return { status: "duplicate", reservation_id: existing.id };
      // a channel's own sale is authoritative: it can use restricted dates, but never exceed inventory
      const r = createReservation(db, actor, { ...b, source: b.source ?? "channel", override_restrictions: true });
      return { status: "created", reservation_id: r.id, code: r.code };
    }
    need(existing, "Unknown external_ref", 404, "not_found");
    if (b.action === "cancel") return { status: "cancelled", ...cancelReservation(db, actor, existing.id, { reason: "cancelled by channel" }) };
    if (b.action === "modify") { modifyReservation(db, actor, existing.id, { ...b, override_restrictions: true }); return { status: "modified", reservation_id: existing.id }; }
    throw new AppError("action must be create, modify or cancel");
  });
}

export { getReservation, eachNight, int, isDate };
