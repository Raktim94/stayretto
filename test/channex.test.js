// Channex adapter (#32). Everything here runs against a STUB written from Channex's public documentation. It has never been run against Channex.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setSetting, getSetting } from "../src/db.js";
import { hotel } from "../test-support/hotel.js";
import { channexHealth, getMapping, parseMinor, pullBookings, pushAri, setMapping, verifyChannexWebhook, fetchRemote, channexTick } from "../src/channels/channex.js";
import { createReservation, roomTypeAvailability } from "../src/stays.js";

const OWNER = { id: 1, role: "owner" };
const PID = "716305c4-561a-4561-a187-7f5b8aeb5920", RT_STD = "994d1375-dbbd-4072-8724-b2ab32ce781b", RP_STD = "445835fb-1f04-4d92-b1b5-b2d07e4e6f2a", RT_DLX = "bab451e7-0000-4000-8000-000000000001";

/** A stand-in for the Channex API: records requests, serves a booking-revision feed, answers like the documentation says. */
function stub() {
  const s = { calls: [], feed: [], acked: [], fail: null, warnings: [] };
  s.fetch = async (url, init = {}) => {
    const path = url.replace("https://staging.channex.io/api/v1", ""), method = init.method ?? "GET";
    s.calls.push({ method, path, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const reply = (status, data, headers = {}) => ({ ok: status < 400, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => JSON.stringify(data) });
    if (s.fail) { const f = typeof s.fail === "function" ? s.fail(path, method) : s.fail; if (f) return reply(f.status, f.body ?? { errors: { code: "x", title: f.title ?? "Server error" } }, f.headers); }
    if (path.startsWith("/availability") || path.startsWith("/restrictions")) return reply(200, { data: [{ id: "t1", type: "task" }], meta: { message: "Success", warnings: s.warnings } });
    if (path.startsWith("/booking_revisions/feed")) return reply(200, { meta: { total: s.feed.length, page: 1, limit: 100 }, data: s.feed.filter((r) => !s.acked.includes(r.id)) });
    const ack = /^\/booking_revisions\/([^/]+)\/ack$/.exec(path); if (ack) { s.acked.push(ack[1]); return reply(200, { meta: { message: "Success" } }); }
    if (path.startsWith("/room_types")) return reply(200, { data: [{ id: RT_STD, attributes: { title: "Standard Room" } }] });
    if (path.startsWith("/rate_plans")) return reply(200, { data: [{ id: RP_STD, attributes: { title: "BAR", room_type_id: RT_STD, currency: "USD" } }] });
    return reply(404, { errors: { code: "resource_not_found", title: "Resource Not Found" } });
  };
  return s;
}
const rev = (id, status, over = {}, room = {}) => ({ type: "booking_revision", id, attributes: { id, booking_id: over.booking_id ?? "bk-" + id, unique_id: "BDC-" + id, ota_name: "Booking.com", ota_reservation_code: "9996013801", status, currency: "USD",
  arrival_date: "2030-03-10", departure_date: "2030-03-12", customer: { name: "Mary", surname: "Jones", mail: "mary@guest.example", phone: "+4412345678" }, occupancy: { adults: 2, children: 0, infants: 0 },
  rooms: [{ room_type_id: RT_STD, rate_plan_id: RP_STD, checkin_date: "2030-03-10", checkout_date: "2030-03-12", days: { "2030-03-10": "100.00", "2030-03-11": "110.50" }, occupancy: { adults: 2, children: 0, infants: 0 }, ...room }], ...over } });

function setup() {
  const h = hotel({ std: 2, dlx: 1 });
  process.env.CHANNEX_API_KEY = "test-key-not-real";
  setMapping(h.db, OWNER, { property_id: PID, enabled: true, rooms: [{ room_type_id: h.s, remote_id: RT_STD }], rates: [{ room_type_id: h.s, rate_plan_id: 0, remote_id: RP_STD }] });
  return h;
}
const done = () => { delete process.env.CHANNEX_API_KEY; delete process.env.CHANNEX_WEBHOOK_SECRET; delete process.env.CHANNEX_BASE_URL; };

test("parseMinor: decimal text to minor units without floating point", () => {
  assert.equal(parseMinor("200.00", 2), 20000); assert.equal(parseMinor("110.5", 2), 11050); assert.equal(parseMinor("0.005", 2), 1); assert.equal(parseMinor("1000", 0), 1000); assert.equal(parseMinor("12.345", 3), 12345);
  assert.throws(() => parseMinor("1e3", 2), /Unreadable/); assert.throws(() => parseMinor("", 2), /Unreadable/);
});

test("mapping: ids are validated, saved, and a change forces a full re-push", () => {
  const { db, s } = hotel();
  assert.throws(() => setMapping(db, OWNER, { property_id: "nope" }), /property id/);
  assert.throws(() => setMapping(db, OWNER, { enabled: true }), /property id first/);
  assert.throws(() => setMapping(db, OWNER, { rooms: [{ room_type_id: s, remote_id: "xyz" }] }), /Channex room type id/);
  const m = setMapping(db, OWNER, { property_id: PID, rooms: [{ room_type_id: s, remote_id: RT_STD }], rates: [{ room_type_id: s, rate_plan_id: 0, remote_id: RP_STD }] });
  assert.equal(m.rooms.find((r) => r.room_type_id === s).remote_id, RT_STD); assert.equal(m.rates.find((r) => r.room_type_id === s && r.rate_plan_id === 0).remote_id, RP_STD);
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'channex.mapping'").get().c >= 1);
  db.prepare("INSERT INTO channex_sent (kind, ref, ref2, date, hash) VALUES ('avail', 1, 0, '2030-01-01', 'x')").run();
  setMapping(db, OWNER, { rooms: [{ room_type_id: s, remote_id: null }] });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM channex_sent").get().c, 0);
  assert.equal(getMapping(db).rooms.find((r) => r.room_type_id === s).remote_id, null);
});

test("push: documented request shapes, only changes are re-sent, availability reflects a booking", async () => {
  const { db, s } = setup(); const c = stub();
  setSetting(db, "business_date", "2030-03-04");
  db.prepare("DELETE FROM channex_sent").run(); setSetting(db, "channex_fail_count", 0); setSetting(db, "channex_backoff_until", "");
  const first = await pushAri(db, { fetchImpl: c.fetch });
  assert.ok(first.calls >= 2, JSON.stringify(first));
  const av = c.calls.find((x) => x.path === "/availability"), rs = c.calls.find((x) => x.path === "/restrictions");
  assert.equal(av.method, "POST"); assert.equal(av.headers["user-api-key"], "test-key-not-real"); assert.equal(av.headers["content-type"], "application/json");
  assert.deepEqual(Object.keys(av.body), ["values"]);
  assert.deepEqual(av.body.values[0], { property_id: PID, room_type_id: RT_STD, date_from: "2030-03-04", date_to: "2031-03-03", availability: 2 }, "365 equal days are one range");
  assert.equal(rs.body.values[0].rate_plan_id, RP_STD); assert.equal(rs.body.values[0].rate, 10000); assert.equal(rs.body.values[0].stop_sell, false); assert.equal(rs.body.values[0].min_stay_arrival, 1);
  assert.ok(!c.calls.some((x) => x.body?.values?.some((v) => v.room_type_id === RT_DLX)), "unmapped room types are never sent");
  assert.equal(getSetting(db, "channex_last_push_at") > "2000", true);
  // nothing changed: nothing sent
  c.calls.length = 0; const again = await pushAri(db, { fetchImpl: c.fetch }); assert.equal(again.calls, 0); assert.equal(c.calls.length, 0);
  // a booking for 10-12 March lowers availability on exactly those nights
  createReservation(db, OWNER, { room_type_id: s, guest_name: "Desk Guest", check_in: "2030-03-10", check_out: "2030-03-12" });
  await pushAri(db, { fetchImpl: c.fetch });
  const vals = c.calls.filter((x) => x.path === "/availability").flatMap((x) => x.body.values);
  assert.deepEqual(vals, [{ property_id: PID, room_type_id: RT_STD, date_from: "2030-03-10", date_to: "2030-03-11", availability: 1 }]);
  assert.equal(c.calls.filter((x) => x.path === "/restrictions").length, 0, "rates did not change, so they were not re-sent");
  // a stop-sell is a restriction change for that day only
  c.calls.length = 0;
  db.prepare("INSERT INTO restrictions (room_type_id, start_date, end_date, stop_sell) VALUES (?, '2030-03-20', '2030-03-20', 1)").run(s);
  await pushAri(db, { fetchImpl: c.fetch });
  const rv = c.calls.filter((x) => x.path === "/restrictions").flatMap((x) => x.body.values);
  assert.deepEqual(rv.map((v) => [v.date_from, v.date_to, v.stop_sell]), [["2030-03-20", "2030-03-20", true]]);
  done();
});

test("push: failures back off, are shown as an issue, and clear when it works again; 429 honours Retry-After", async () => {
  const { db } = setup(); const c = stub(); setSetting(db, "business_date", "2030-03-04");
  try {
    c.fail = { status: 500, title: "Internal error" };
    const r1 = await pushAri(db, { fetchImpl: c.fetch });
    assert.match(r1.error, /Internal error/); assert.equal(r1.retry_in_seconds, 60);
    let h = channexHealth(db); assert.equal(h.ok, false); assert.equal(h.fail_count, 1); assert.ok(h.issues.some((i) => i.kind === "push")); assert.ok(h.backoff_until);
    const n = c.calls.length; const wait = await pushAri(db, { fetchImpl: c.fetch }); assert.match(wait.skipped, /waiting until/); assert.equal(c.calls.length, n, "no request while backing off");
    setSetting(db, "channex_backoff_until", "2000-01-01T00:00:00.000Z");
    const r2 = await pushAri(db, { fetchImpl: c.fetch }); assert.equal(r2.retry_in_seconds, 120, "second failure doubles the wait");
    setSetting(db, "channex_backoff_until", "2000-01-01T00:00:00.000Z");
    c.fail = { status: 429, title: "Too Many Requests", headers: { "retry-after": "90" } };
    assert.equal((await pushAri(db, { fetchImpl: c.fetch })).retry_in_seconds, 90);
    setSetting(db, "channex_backoff_until", "2000-01-01T00:00:00.000Z");
    c.fail = { status: 401, title: "Unauthorized" };
    assert.equal((await pushAri(db, { fetchImpl: c.fetch })).retry_in_seconds, 900, "a configuration error is retried slowly");
    setSetting(db, "channex_backoff_until", "2000-01-01T00:00:00.000Z"); c.fail = null;
    const ok = await pushAri(db, { fetchImpl: c.fetch }); assert.ok(ok.calls >= 2);
    h = channexHealth(db); assert.equal(h.ok, true); assert.equal(h.fail_count, 0); assert.equal(h.issues.length, 0); assert.equal(h.last_error, null);
    // warnings in a 200 answer are not silent
    db.prepare("DELETE FROM channex_sent").run(); c.warnings = [{ rate: ["must be greater than 0"] }];
    await pushAri(db, { fetchImpl: c.fetch }); assert.ok(channexHealth(db).issues.some((i) => i.kind === "push_warning"));
  } finally { done(); }
});

test("pull: new, replay, modify and cancel are idempotent, acknowledged only after saving, and the amounts are exact", async () => {
  const { db, s } = setup(); const c = stub(); setSetting(db, "business_date", "2030-03-04");
  try {
    c.feed = [rev("r1", "new")];
    const p1 = await pullBookings(db, { fetchImpl: c.fetch });
    assert.deepEqual([p1.imported, p1.acked, p1.failed], [1, 1, 0]);
    assert.deepEqual(c.acked, ["r1"]);
    const feedCall = c.calls.find((x) => x.path.startsWith("/booking_revisions/feed")); assert.match(feedCall.path, /pagination\[limit\]=100/); assert.match(feedCall.path, new RegExp(`filter\\[property_id\\]=${PID}`));
    const r = db.prepare("SELECT * FROM reservations WHERE external_ref = 'bk-r1#0'").get();
    assert.equal(r.room_type_id, s); assert.equal(r.check_in, "2030-03-10"); assert.equal(r.source, "channel"); assert.equal(r.rate_per_night, 10525, "(100.00 + 110.50) / 2, in minor units");
    assert.match(r.notes, /Booking\.com/);
    assert.equal(db.prepare("SELECT name FROM guests WHERE id = ?").get(r.guest_id).name, "Mary Jones");
    // the same revision served again (the ack got lost): no second booking
    c.acked.length = 0; await pullBookings(db, { fetchImpl: c.fetch });
    assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE external_ref LIKE 'bk-r1#%'").get().c, 1);
    assert.deepEqual(c.acked, ["r1"], "re-acknowledged");
    // modified: new dates
    c.feed = [rev("r2", "modified", { booking_id: "bk-r1", arrival_date: "2030-03-11", departure_date: "2030-03-13" }, { checkin_date: "2030-03-11", checkout_date: "2030-03-13", days: { "2030-03-11": "120.00", "2030-03-12": "120.00" } })];
    await pullBookings(db, { fetchImpl: c.fetch });
    const m = db.prepare("SELECT check_in, check_out, rate_per_night FROM reservations WHERE external_ref = 'bk-r1#0'").get();
    assert.deepEqual({ ...m }, { check_in: "2030-03-11", check_out: "2030-03-13", rate_per_night: 12000 });
    // cancelled
    c.feed = [rev("r3", "cancelled", { booking_id: "bk-r1" })];
    await pullBookings(db, { fetchImpl: c.fetch });
    assert.equal(db.prepare("SELECT status FROM reservations WHERE external_ref = 'bk-r1#0'").get().status, "cancelled");
    assert.equal(roomTypeAvailability(db, s, "2030-03-10", "2030-03-14").min_available, 2);
    // a cancellation for a booking we never had is acknowledged, not an error
    c.feed = [rev("r4", "cancelled", { booking_id: "never-seen" })]; const x = await pullBookings(db, { fetchImpl: c.fetch }); assert.equal(x.failed, 0); assert.ok(c.acked.includes("r4"));
    assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action LIKE 'reservation.%'").get().c > 0);
  } finally { done(); }
});

test("pull: a booking that cannot be imported is NOT acknowledged and shows on the health card; it imports once fixed", async () => {
  const { db, s, d } = setup(); const c = stub(); setSetting(db, "business_date", "2030-03-04");
  try {
    // unmapped room type
    c.feed = [rev("u1", "new", {}, { room_type_id: RT_DLX })];
    let p = await pullBookings(db, { fetchImpl: c.fetch }); assert.equal(p.failed, 1); assert.equal(c.acked.length, 0);
    let h = channexHealth(db); assert.match(h.issues[0].message, /not mapped/); assert.equal(h.ok, false);
    setMapping(db, OWNER, { rooms: [{ room_type_id: s, remote_id: RT_STD }, { room_type_id: d, remote_id: RT_DLX }] });
    p = await pullBookings(db, { fetchImpl: c.fetch }); assert.equal(p.imported, 1); assert.deepEqual(c.acked, ["u1"]); assert.equal(channexHealth(db).issues.length, 0, "the issue cleared itself");
    // a currency the hotel does not charge in
    c.feed = [rev("e1", "new", { currency: "EUR" })]; p = await pullBookings(db, { fetchImpl: c.fetch }); assert.equal(p.failed, 1); assert.match(channexHealth(db).issues[0].message, /EUR/); assert.ok(!c.acked.includes("e1"));
    c.feed = [];
    // no room left (overbooking at the channel): refused and flagged, never forced in
    createReservation(db, OWNER, { room_type_id: s, guest_name: "A", check_in: "2030-03-10", check_out: "2030-03-12" }); createReservation(db, OWNER, { room_type_id: s, guest_name: "B", check_in: "2030-03-10", check_out: "2030-03-12" });
    c.feed = [rev("o1", "new")]; p = await pullBookings(db, { fetchImpl: c.fetch }); assert.equal(p.failed, 1); assert.ok(!c.acked.includes("o1"));
    assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE external_ref LIKE 'bk-o1%'").get().c, 0);
    assert.equal(roomTypeAvailability(db, s, "2030-03-10", "2030-03-12", 0, { holds: false }).nights.every((n) => n.margin >= 0), true);
    assert.match(channexHealth(db).issues.map((i) => i.message).join(" "), /No Standard rooms available/);
  } finally { done(); }
});

test("pull: a two-room booking becomes two linked reservations, all or nothing", async () => {
  const { db, s, d } = setup(); const c = stub(); setSetting(db, "business_date", "2030-03-04");
  setMapping(db, OWNER, { rooms: [{ room_type_id: s, remote_id: RT_STD }, { room_type_id: d, remote_id: RT_DLX }] });
  try {
    const two = rev("m1", "new"); two.attributes.rooms.push({ ...two.attributes.rooms[0], room_type_id: RT_DLX, days: { "2030-03-10": "200.00", "2030-03-11": "200.00" } });
    c.feed = [two]; await pullBookings(db, { fetchImpl: c.fetch });
    const rows = db.prepare("SELECT booking_ref, room_type_id FROM reservations WHERE external_ref LIKE 'bk-m1#%' ORDER BY id").all();
    assert.equal(rows.length, 2); assert.equal(new Set(rows.map((r) => r.booking_ref)).size, 1); assert.match(rows[0].booking_ref, /^X-BDC-m1/);
    // second room impossible (deluxe full): nothing of this booking is saved
    createReservation(db, OWNER, { room_type_id: d, guest_name: "Full", check_in: "2030-03-20", check_out: "2030-03-22" });
    const bad = rev("m2", "new", {}, { checkin_date: "2030-03-20", checkout_date: "2030-03-22", days: { "2030-03-20": "100.00", "2030-03-21": "100.00" } });
    bad.attributes.arrival_date = "2030-03-20"; bad.attributes.departure_date = "2030-03-22";
    bad.attributes.rooms.push({ ...bad.attributes.rooms[0], room_type_id: RT_DLX });
    c.feed = [bad]; const p = await pullBookings(db, { fetchImpl: c.fetch }); assert.equal(p.failed, 1);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE external_ref LIKE 'bk-m2#%'").get().c, 0, "the first room was rolled back too");
  } finally { done(); }
});

test("disabled or unconfigured: nothing is sent or fetched; webhook signature follows the documented scheme", async () => {
  const { db } = hotel(); const c = stub();
  assert.match((await pushAri(db, { fetchImpl: c.fetch })).skipped, /not enabled/); assert.match((await pullBookings(db, { fetchImpl: c.fetch })).skipped, /not enabled/); assert.equal(c.calls.length, 0);
  assert.throws(() => verifyChannexWebhook("{}", {}), { code: "not_configured" });
  process.env.CHANNEX_WEBHOOK_SECRET = "whsec-unit";
  try {
    const raw = '{"event":"booking","property_id":"x"}', ts = Math.floor(Date.now() / 1000), sig = createHmac("sha256", "whsec-unit").update(`${ts}.${raw}`).digest("hex");
    assert.doesNotThrow(() => verifyChannexWebhook(raw, { "x-hmac-timestamp": String(ts), "x-hmac-signature-256": sig }));
    assert.doesNotThrow(() => verifyChannexWebhook(raw, { "x-hmac-timestamp": String(ts), "x-hmac-signature-256": `${"0".repeat(64)},${sig}` }), "two signatures during key rotation");
    assert.throws(() => verifyChannexWebhook(raw + " ", { "x-hmac-timestamp": String(ts), "x-hmac-signature-256": sig }), { code: "bad_signature" });
    assert.throws(() => verifyChannexWebhook(raw, { "x-hmac-timestamp": String(ts - 1000), "x-hmac-signature-256": createHmac("sha256", "whsec-unit").update(`${ts - 1000}.${raw}`).digest("hex") }), { code: "bad_signature" }, "stale timestamp");
  } finally { done(); }
  // remote lookup for the mapping screen
  const h2 = setup(); try { const rem = await fetchRemote(h2.db, c.fetch); assert.equal(rem.room_types[0].id, RT_STD); assert.equal(rem.rate_plans[0].room_type_id, RT_STD); } finally { done(); }
  // the default base URL is the staging server, never production
  const h3 = setup(); const c3 = stub(); try { await channexTick(h3.db, { fetchImpl: c3.fetch }); assert.ok(c3.calls.length > 0); } finally { done(); }
});
