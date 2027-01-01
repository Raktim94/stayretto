// Channex channel-manager adapter (#32). Channex (https://channex.io) is an aggregator that publishes open API documentation and a staging environment.
// THIS ADAPTER HAS NEVER BEEN RUN AGAINST CHANNEX (not even the staging server). It was written from the public documentation
// (docs.channex.io: ARI, rate limits, bookings and booking revisions, webhooks) and is tested only against stubbed HTTP written from those pages.
// What it does: pushes availability, rates and restrictions (only what changed since the last successful push), pulls booking revisions
// (new / modified / cancelled) into the same create-modify-cancel path the signed channel webhook uses, and acknowledges a revision only after it was saved.
// The API key comes from the environment (CHANNEX_API_KEY), never from the database. CHANNEX_BASE_URL defaults to the STAGING server; production must be chosen on purpose.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AppError, addDays, audit, businessDate, getSetting, need, setSetting, tx } from "../db.js";
import { safeFetch } from "../safefetch.js";
import { applyChannelReservation, ratesSnapshot } from "../channels.js";
import { rateGrid } from "../pricing.js";
import { roomTypeAvailability } from "../stays.js";
import { currencyDigits } from "../docs.js";

export const NEVER_RUN = "Implemented from Channex's documentation and tested against stubbed HTTP only. Never run against Channex.";
const PROVIDER = "channex";
const baseUrl = () => (process.env.CHANNEX_BASE_URL || "https://staging.channex.io/api/v1").replace(/\/$/, "");
export const channexStatus = () => ({ configured: !!process.env.CHANNEX_API_KEY, base_url: baseUrl(), production: !/staging\./.test(baseUrl()), webhook_secret: !!process.env.CHANNEX_WEBHOOK_SECRET });
const now = () => new Date().toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CALLS_PER_TICK = 8;   // Channex allows 10 availability and 10 restriction requests per minute per property
const CHUNK = 400;               // values per message (the docs give a 10 MB message limit, no count)

// ---------- HTTP ----------
class ChannexError extends Error { constructor(message, status, retryAfter) { super(message); this.status = status; this.retryAfter = retryAfter; } }
async function call(method, path, body, fetchImpl = safeFetch) {
  const key = process.env.CHANNEX_API_KEY;
  need(key, "Channex is not configured on this server (CHANNEX_API_KEY)", 503, "not_configured");
  const res = await fetchImpl(`${baseUrl()}${path}`, { method, headers: { "user-api-key": key, accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  let data = {}; try { data = JSON.parse(await res.text()); } catch { /* not json */ }
  if (!res.ok) {
    const detail = data?.errors?.title ?? `HTTP ${res.status}`;
    const retry = Number(res.headers?.get?.("retry-after") ?? data?.errors?.details?.retry_after ?? 0) || 0;
    throw new ChannexError(`Channex: ${String(detail).slice(0, 160)}`, res.status, retry);
  }
  return data;
}

// ---------- state, issues, health ----------
const st = (db, k) => getSetting(db, `channex_${k}`) ?? "";
const setSt = (db, k, v) => setSetting(db, `channex_${k}`, v);

export function raiseIssue(db, kind, ref, message) {
  const t = now();
  db.prepare(`INSERT INTO channel_issues (provider, kind, ref, message, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, kind, ref) DO UPDATE SET message = excluded.message, last_at = excluded.last_at, count = count + 1, resolved_at = NULL`).run(PROVIDER, kind, String(ref), String(message).slice(0, 300), t, t);
}
export const resolveIssue = (db, kind, ref) => db.prepare("UPDATE channel_issues SET resolved_at = ? WHERE provider = ? AND kind = ? AND ref = ? AND resolved_at IS NULL").run(now(), PROVIDER, kind, String(ref));

export function channexHealth(db) {
  const cfg = channexStatus(), enabled = st(db, "enabled") === "1";
  const issues = db.prepare("SELECT kind, ref, message, count, first_at, last_at FROM channel_issues WHERE provider = ? AND resolved_at IS NULL ORDER BY last_at DESC LIMIT 20").all(PROVIDER);
  const failing = Number(st(db, "fail_count") || 0) > 0;
  return { provider: "Channex", enabled, configured: cfg.configured, production: cfg.production, property_id: st(db, "property_id") || null, last_push_at: st(db, "last_push_at") || null, last_pull_at: st(db, "last_pull_at") || null,
    fail_count: Number(st(db, "fail_count") || 0), last_error: st(db, "last_error") || null, backoff_until: st(db, "backoff_until") || null, issues, ok: enabled && cfg.configured && !failing && !issues.length, never_run: NEVER_RUN };
}
const backoff = (db, err) => {
  const n = Number(st(db, "fail_count") || 0) + 1;
  const secs = err?.status === 429 ? Math.max(err.retryAfter || 0, 30) : err?.status >= 400 && err.status < 500 && err.status !== 408 ? 900 : Math.min(60 * 2 ** (n - 1), 3600);
  setSt(db, "fail_count", n); setSt(db, "last_error", String(err.message).slice(0, 200)); setSt(db, "backoff_until", new Date(Date.now() + secs * 1000).toISOString());
  return { secs };
};
const succeeded = (db) => { setSt(db, "fail_count", 0); setSt(db, "last_error", ""); setSt(db, "backoff_until", ""); };
const waiting = (db) => { const b = st(db, "backoff_until"); return b && b > now() ? b : null; };
const ready = (db) => st(db, "enabled") === "1" && channexStatus().configured && UUID.test(st(db, "property_id"));

// ---------- mapping ----------
export function getMapping(db) {
  const rooms = db.prepare("SELECT t.id room_type_id, t.name, m.remote_id FROM room_types t LEFT JOIN channex_rooms m ON m.room_type_id = t.id ORDER BY t.base_rate").all();
  const rates = [];
  for (const t of rooms) {
    const std = db.prepare("SELECT remote_id FROM channex_rates WHERE room_type_id = ? AND rate_plan_id = 0").get(t.room_type_id);
    rates.push({ room_type_id: t.room_type_id, room_type: t.name, rate_plan_id: 0, plan: "Standard rate", remote_id: std?.remote_id ?? null });
    for (const p of db.prepare("SELECT id, code, name FROM rate_plans WHERE active = 1 ORDER BY code").all()) {
      const m = db.prepare("SELECT remote_id FROM channex_rates WHERE room_type_id = ? AND rate_plan_id = ?").get(t.room_type_id, p.id);
      rates.push({ room_type_id: t.room_type_id, room_type: t.name, rate_plan_id: p.id, plan: `${p.code}: ${p.name}`, remote_id: m?.remote_id ?? null });
    }
  }
  return { property_id: st(db, "property_id") || null, enabled: st(db, "enabled") === "1", rooms, rates, status: channexStatus(), health: channexHealth(db) };
}

export function setMapping(db, user, b) {
  return tx(db, () => {
    if (b.property_id !== undefined) { need(b.property_id === "" || UUID.test(b.property_id), "The Channex property id looks like 716305c4-561a-4561-a187-7f5b8aeb5920"); setSt(db, "property_id", b.property_id); }
    if (b.enabled !== undefined) { if (b.enabled) need(UUID.test(st(db, "property_id")), "Enter the Channex property id first"); setSt(db, "enabled", b.enabled ? "1" : "0"); }
    for (const r of b.rooms ?? []) {
      need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(r.room_type_id), "Room type not found", 404, "not_found");
      if (!r.remote_id) db.prepare("DELETE FROM channex_rooms WHERE room_type_id = ?").run(r.room_type_id);
      else { need(UUID.test(r.remote_id), "A Channex room type id looks like 994d1375-dbbd-4072-8724-b2ab32ce781b"); db.prepare("INSERT INTO channex_rooms (room_type_id, remote_id) VALUES (?, ?) ON CONFLICT(room_type_id) DO UPDATE SET remote_id = excluded.remote_id").run(r.room_type_id, r.remote_id); }
    }
    for (const r of b.rates ?? []) {
      need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(r.room_type_id), "Room type not found", 404, "not_found");
      need(r.rate_plan_id === 0 || db.prepare("SELECT 1 FROM rate_plans WHERE id = ?").get(r.rate_plan_id), "Rate plan not found", 404, "not_found");
      if (!r.remote_id) db.prepare("DELETE FROM channex_rates WHERE room_type_id = ? AND rate_plan_id = ?").run(r.room_type_id, r.rate_plan_id);
      else { need(UUID.test(r.remote_id), "A Channex rate plan id looks like 445835fb-1f04-4d92-b1b5-b2d07e4e6f2a"); db.prepare("INSERT INTO channex_rates (room_type_id, rate_plan_id, remote_id) VALUES (?, ?, ?) ON CONFLICT(room_type_id, rate_plan_id) DO UPDATE SET remote_id = excluded.remote_id").run(r.room_type_id, r.rate_plan_id, r.remote_id); }
    }
    db.prepare("DELETE FROM channex_sent").run(); // a changed mapping means everything is sent again
    audit(db, user?.id, "channex.mapping", "channex", 0, { property_id: st(db, "property_id"), enabled: st(db, "enabled") === "1", rooms: (b.rooms ?? []).length, rates: (b.rates ?? []).length });
    return getMapping(db);
  });
}

/** The room types and rate plans Channex knows for the property, to pick ids from on the mapping screen. */
export async function fetchRemote(db, fetchImpl) {
  const pid = st(db, "property_id"); need(UUID.test(pid), "Enter the Channex property id first");
  const [rt, rp] = await Promise.all([call("GET", `/room_types?filter[property_id]=${pid}`, undefined, fetchImpl), call("GET", `/rate_plans?filter[property_id]=${pid}`, undefined, fetchImpl)]);
  return { room_types: (rt.data ?? []).map((x) => ({ id: x.id ?? x.attributes?.id, title: x.attributes?.title })), rate_plans: (rp.data ?? []).map((x) => ({ id: x.id ?? x.attributes?.id, title: x.attributes?.title, room_type_id: x.attributes?.room_type_id ?? x.relationships?.room_type?.data?.id ?? null, currency: x.attributes?.currency })) };
}

// ---------- push: availability, rates, restrictions ----------
const hashOf = (v) => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 16);

/** Group dates (sorted) into runs of consecutive days with the same value. */
function runs(items) {
  const out = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (last && last.hash === it.hash && addDays(last.to, 1) === it.date) last.to = it.date; else out.push({ from: it.date, to: it.date, hash: it.hash, value: it.value });
  }
  return out;
}
const diff = (db, kind, ref, ref2, days) => {
  const have = new Map(db.prepare("SELECT date, hash FROM channex_sent WHERE kind = ? AND ref = ? AND ref2 = ?").all(kind, ref, ref2).map((r) => [r.date, r.hash]));
  return days.filter((d) => have.get(d.date) !== d.hash);
};

function pending(db, from, horizon = 365) {
  const pid = st(db, "property_id"), avail = [], rest = [];
  const snap = ratesSnapshot(db, from, horizon);
  for (const m of db.prepare("SELECT * FROM channex_rooms").all()) {
    const t = snap.room_types.find((x) => x.room_type_id === m.room_type_id); if (!t) continue;
    const days = t.nights.map((n) => ({ date: n.date, value: n.available, hash: hashOf(n.available) }));
    for (const r of runs(diff(db, "avail", m.room_type_id, 0, days))) avail.push({ meta: { kind: "avail", ref: m.room_type_id, ref2: 0, from: r.from, to: r.to, hash: r.hash }, row: { property_id: pid, room_type_id: m.remote_id, date_from: r.from, date_to: r.to, availability: r.value } });
  }
  for (const m of db.prepare("SELECT * FROM channex_rates").all()) {
    if (!db.prepare("SELECT 1 FROM channex_rooms WHERE room_type_id = ?").get(m.room_type_id)) continue; // a rate plan needs its room type mapped too
    const days = [];
    for (let s = from; s < addDays(from, horizon); s = addDays(s, 62)) {
      const g = rateGrid(db, s, Math.min(62, Math.round((Date.parse(addDays(from, horizon)) - Date.parse(s)) / 864e5)), m.rate_plan_id || null);
      const t = g.types.find((x) => x.room_type_id === m.room_type_id);
      for (const d of t?.days ?? []) {
        const v = { rate: d.rate > 0 ? d.rate : null, min_stay_arrival: d.min_los || 1, max_stay: d.max_los || 0, closed_to_arrival: !!d.cta, closed_to_departure: !!d.ctd, stop_sell: !!d.stop_sell };
        days.push({ date: d.date, value: v, hash: hashOf(v) });
      }
    }
    for (const r of runs(diff(db, "rest", m.room_type_id, m.rate_plan_id, days))) {
      const { rate, ...rest2 } = r.value;
      rest.push({ meta: { kind: "rest", ref: m.room_type_id, ref2: m.rate_plan_id, from: r.from, to: r.to, hash: r.hash }, row: { property_id: pid, rate_plan_id: m.remote_id, date_from: r.from, date_to: r.to, ...(rate != null && { rate }), ...rest2 } });
    }
  }
  return { avail, rest };
}

async function send(db, path, chunk, fetchImpl) {
  const res = await call("POST", path, { values: chunk.map((c) => c.row) }, fetchImpl);
  const warnings = res?.meta?.warnings ?? [];
  tx(db, () => {
    for (const c of chunk) { // record what was accepted, day by day
      for (let d = c.meta.from; d <= c.meta.to; d = addDays(d, 1)) db.prepare("INSERT INTO channex_sent (kind, ref, ref2, date, hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, ref, ref2, date) DO UPDATE SET hash = excluded.hash").run(c.meta.kind, c.meta.ref, c.meta.ref2, d, c.meta.hash);
    }
  });
  return warnings;
}

/** Push what changed since the last successful push. Stops at the first failure and waits (backoff) before trying again. */
export async function pushAri(db, { fetchImpl, force = false } = {}) {
  if (!ready(db)) return { skipped: "Channex is not enabled, not configured or has no property id" };
  const wait = waiting(db); if (wait && !force) return { skipped: `waiting until ${wait} after a failure` };
  const { avail, rest } = pending(db, businessDate(db));
  let calls = 0, values = 0; const warnings = [];
  try {
    // availability goes first: it is the part that protects against overbooking (Channex advises the same). Each endpoint has its own per-minute allowance.
    for (const [path, list] of [["/availability", avail], ["/restrictions", rest]]) {
      for (let i = 0, n = 0; i < list.length && n < MAX_CALLS_PER_TICK; i += CHUNK, n++) {
        const chunk = list.slice(i, i + CHUNK); warnings.push(...await send(db, path, chunk, fetchImpl)); calls++; values += chunk.length;
      }
    }
  } catch (err) {
    const b = backoff(db, err); raiseIssue(db, "push", "ari", err.message);
    return { error: err.message, retry_in_seconds: b.secs, calls, values };
  }
  succeeded(db); resolveIssue(db, "push", "ari"); setSt(db, "last_push_at", now());
  if (warnings.length) raiseIssue(db, "push_warning", "ari", `Channex rejected some values: ${JSON.stringify(warnings[0]).slice(0, 200)}`); else resolveIssue(db, "push_warning", "ari");
  const left = (avail.length + rest.length) - values;
  return { calls, values, remaining: Math.max(0, left), warnings: warnings.length };
}

// ---------- pull: booking revisions ----------
/** "200.00" -> 20000 using the currency's digits, with integer arithmetic only (half up). */
export function parseMinor(text, digits) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(text ?? "").trim());
  need(m, `Unreadable amount "${String(text).slice(0, 20)}"`);
  const frac = (m[3] ?? "").padEnd(digits + 1, "0");
  let n = BigInt(m[2] + frac.slice(0, digits)); if (Number(frac[digits] ?? 0) >= 5) n += 1n;
  return Number(m[1] ? -n : n);
}

/**
 * Turn one booking revision into reservation changes (one reservation per room of the booking). Returns what happened per room.
 * Throws a clear message when it cannot (unmapped room type, other currency, no room left); the caller then leaves the revision unacknowledged.
 */
export function applyRevision(db, rev) {
  const a = rev.attributes ?? rev;
  const status = a.status; need(["new", "modified", "cancelled"].includes(status), `Unknown booking status "${status}"`);
  const bookingId = a.booking_id ?? rev.booking_id; need(bookingId, "The revision has no booking id");
  const cur = String(a.currency ?? "").toUpperCase(), hotelCur = String(getSetting(db, "currency") || "").toUpperCase();
  need(status === "cancelled" || cur === hotelCur, `Booking is in ${cur || "an unknown currency"} but the hotel charges in ${hotelCur}; it cannot be imported without a conversion the hotel has approved`);
  const digits = currencyDigits(hotelCur), rooms = a.rooms ?? [];
  need(rooms.length >= 1, "The booking has no rooms");
  const guestName = [a.customer?.name, a.customer?.surname].filter(Boolean).join(" ").trim() || "Channel guest";
  const out = [];
  tx(db, () => {
    rooms.forEach((rm, i) => {
      const ref = `${bookingId}#${i}`;
      if (status === "cancelled") {
        const ex = db.prepare("SELECT id, status FROM reservations WHERE external_ref = ?").get(ref);
        if (!ex) { out.push({ ref, result: "unknown" }); return; }
        if (ex.status === "cancelled") { out.push({ ref, result: "already_cancelled" }); return; }
        out.push({ ref, result: applyChannelReservation(db, { action: "cancel", external_ref: ref }).status }); return;
      }
      const local = db.prepare("SELECT room_type_id FROM channex_rooms WHERE remote_id = ?").get(rm.room_type_id);
      need(local, `Room type ${rm.room_type_id} is not mapped to a room type of this hotel (Channels > Channex)`);
      const prices = Object.values(rm.days ?? {}).map((p) => parseMinor(p, digits)), nights = prices.length;
      need(nights >= 1, "The booking has no priced nights");
      const rate = Math.round(prices.reduce((x, y) => x + y, 0) / nights);
      const exists = db.prepare("SELECT id FROM reservations WHERE external_ref = ?").get(ref);
      const body = { external_ref: ref, room_type_id: local.room_type_id, check_in: rm.checkin_date ?? a.arrival_date, check_out: rm.checkout_date ?? a.departure_date, adults: Math.max(1, rm.occupancy?.adults ?? a.occupancy?.adults ?? 1),
        children: rm.occupancy?.children ?? 0, rate_per_night: rate, guest_name: guestName, email: a.customer?.mail ?? "", phone: a.customer?.phone ?? "", source: "channel",
        notes: `${a.ota_name ?? "Channel"} ${a.ota_reservation_code ?? a.unique_id ?? ""}`.trim().slice(0, 200) };
      if (status === "new" && exists) { out.push({ ref, result: "duplicate" }); return; }
      const action = exists ? "modify" : "create";
      const r = applyChannelReservation(db, action === "modify" ? { ...body, action, guest_name: undefined, email: undefined, phone: undefined, source: undefined } : { ...body, action });
      out.push({ ref, result: r.status, reservation_id: r.reservation_id });
    });
    if (rooms.length > 1 && status !== "cancelled") {
      const bref = `X-${String(a.unique_id ?? bookingId).slice(0, 24)}`;
      db.prepare(`UPDATE reservations SET booking_ref = ? WHERE external_ref LIKE ? ESCAPE '\\'`).run(bref, `${bookingId.replace(/[%_\\]/g, "\\$&")}#%`);
    }
  });
  return out;
}

/** Fetch revisions not yet acknowledged, import each, acknowledge those that were saved. A revision that cannot be imported stays unacknowledged and is shown on the health card. */
export async function pullBookings(db, { fetchImpl, force = false } = {}) {
  if (!ready(db)) return { skipped: "Channex is not enabled, not configured or has no property id" };
  const wait = waiting(db); if (wait && !force) return { skipped: `waiting until ${wait} after a failure` };
  let imported = 0, failed = 0, acked = 0;
  try {
    const feed = await call("GET", `/booking_revisions/feed?filter[property_id]=${st(db, "property_id")}&order[inserted_at]=asc&pagination[limit]=100`, undefined, fetchImpl);
    for (const rev of feed.data ?? []) {
      const ref = rev.attributes?.booking_id ?? rev.id;
      try {
        applyRevision(db, rev); imported++;
        await call("POST", `/booking_revisions/${rev.id}/ack`, undefined, fetchImpl); acked++;
        resolveIssue(db, "booking", ref);
      } catch (err) {
        if (err instanceof ChannexError) throw err; // the API itself is failing: stop and back off
        failed++; raiseIssue(db, "booking", ref, `${rev.attributes?.status ?? "revision"} ${rev.attributes?.ota_name ?? ""} ${rev.attributes?.unique_id ?? ref}: ${err.message}`.replace(/\s+/g, " "));
      }
    }
  } catch (err) { const b = backoff(db, err); raiseIssue(db, "pull", "feed", err.message); return { error: err.message, retry_in_seconds: b.secs, imported, failed }; }
  resolveIssue(db, "pull", "feed"); if (!failed) succeeded(db); setSt(db, "last_pull_at", now());
  return { imported, acked, failed };
}

export async function channexTick(db, opts = {}) { return { pull: await pullBookings(db, opts), push: await pushAri(db, opts) }; } // bookings first, so the inventory pushed already includes them

/** Webhook from Channex: only a signal to pull. Signature per docs (x-hmac-timestamp, x-hmac-signature-256 = HMAC-SHA256 of "{timestamp}.{raw body}"). */
export function verifyChannexWebhook(raw, headers) {
  const secret = process.env.CHANNEX_WEBHOOK_SECRET;
  need(secret, "The Channex webhook is not configured (CHANNEX_WEBHOOK_SECRET)", 503, "not_configured");
  const ts = Number(headers["x-hmac-timestamp"]), sigs = String(headers["x-hmac-signature-256"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = () => new AppError("Invalid signature", 401, "bad_signature");
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300 || !sigs.length) throw bad();
  const want = createHmac("sha256", secret).update(`${ts}.${raw}`).digest();
  if (!sigs.some((s) => { const g = Buffer.from(s, "hex"); return g.length === want.length && timingSafeEqual(g, want); })) throw bad();
}
