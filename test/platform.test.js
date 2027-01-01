import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, setSetting, getSetting } from "../src/db.js";
import { createUser, hashPassword } from "../src/auth.js";
import { checkIn, checkOut, createReservation, getReservation, roomTypeAvailability } from "../src/stays.js";
import { postCharge, postPayment, closeFolioIfSettled } from "../src/billing.js";
import { hotp, verifyTotp, newSecret, base32, base32Decode } from "../src/totp.js";
import { backupTo, restoreFrom, verifyBackup } from "../src/backup.js";
import { addIcalFeed, applyIcalImport, exportIcal, flushOutbox, handleChannelReservation, parseIcal, queueAvailabilityUpdate, syncIcalFeeds } from "../src/channels.js";
import { flushMessages, listMessages, queuePreArrival, queueTemplate } from "../src/messages.js";
import { getPrecheckin, publicAvailability, publicBook, submitPrecheckin } from "../src/public.js";
import { TenantPool, provisionTenant } from "../src/hosted.js";
import { flash, sourceReport, summary } from "../src/reports.js";
import { invoicesCsv, toCsv } from "../src/exports.js";
import { createApp } from "../src/server.js";

const D = "2030-03-04";
const OWNER = { id: 1, role: "owner" };
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };
function hotel(rooms = 2) {
  const db = openDb(":memory:");
  setSetting(db, "business_date", D);
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Standard', 10000, 2, 1)").run().lastInsertRowid);
  for (let i = 1; i <= rooms; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(100 + i), std);
  return { db, std };
}
const book = (db, std, ci = D, co = "2030-03-06", x = {}) => createReservation(db, OWNER, { room_type_id: std, guest_name: "Anita Rao", check_in: ci, check_out: co, ...x });
const sign = (secret, body) => createHmac("sha256", secret).update(body).digest("hex");

test("TOTP matches the RFC 6238 test vector and tolerates one step of clock drift", () => {
  const secret = base32(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(hotp(secret, Math.floor(59 / 30)), "287082"); // RFC 6238 appendix B, T=59, last six digits of 94287082
  assert.equal(verifyTotp(secret, "287082", 59_000), true);
  assert.equal(verifyTotp(secret, "287082", 59_000 + 30_000), true); // one step late
  assert.equal(verifyTotp(secret, "287082", 59_000 + 120_000), false);
  assert.equal(verifyTotp(secret, "12345", 59_000), false);
  assert.deepEqual(base32Decode(newSecret()).length, 20);
});

test("backup: verified snapshot, retention, restore to a new path", () => {
  const { db, std } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  book(db, std);
  const dir = mkdtempSync(join(tmpdir(), "bk-"));
  const first = backupTo(db, dir, 2);
  assert.equal(first.ok, true); assert.ok(first.users >= 1); assert.equal(first.schema_version, 29);
  assert.equal(verifyBackup(first.file).ok, true);
  const target = join(mkdtempSync(join(tmpdir(), "rs-")), "restored.db");
  const out = restoreFrom(first.file, target);
  assert.equal(out.ok, true);
  const restored = openDb(target);
  assert.equal(restored.prepare("SELECT COUNT(*) c FROM reservations").get().c, 1);
  assert.equal(verifyBackup(join(dir, "nonexistent.db")).ok, false);
  assert.throws(() => restoreFrom(join(dir, "nonexistent.db"), target), /not usable/);
});

test("iCal export lists sold-out nights; import parses events, blocks inventory, and removes blocks that vanish upstream", () => {
  const { db, std } = hotel(1);
  const { token } = addIcalFeed(db, OWNER, { room_type_id: std, name: "Website calendar", direction: "export" });
  book(db, std, "2030-03-06", "2030-03-08");
  const ics = exportIcal(db, token);
  assert.match(ics, /BEGIN:VCALENDAR/); assert.match(ics, /DTSTART;VALUE=DATE:20300306/); assert.match(ics, /DTEND;VALUE=DATE:20300308/);
  assert.equal(code(() => exportIcal(db, "wrong")), "not_found");
  const sample = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:abc-1", "DTSTART;VALUE=DATE:20300310", "DTEND;VALUE=DATE:20300312", "SUMMARY:Reserved", "END:VEVENT",
    "BEGIN:VEVENT", "UID:abc-2", "DTSTART:20300315T140000Z", "DTEND:20300317T100000Z", "STATUS:CANCELLED", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const events = parseIcal(sample);
  assert.equal(events.length, 1); assert.deepEqual(events[0], { uid: "abc-1", start: "2030-03-10", end: "2030-03-12" });
  const feed = db.prepare("SELECT * FROM ical_feeds WHERE id = ?").get(addIcalFeed(db, OWNER, { room_type_id: std, name: "Airbnb", direction: "import", url: "https://example.test/cal.ics" }).id);
  applyIcalImport(db, feed, events);
  assert.equal(roomTypeAvailability(db, std, "2030-03-10", "2030-03-12").min_available, 0);
  assert.equal(code(() => book(db, std, "2030-03-10", "2030-03-11")), "no_availability");
  applyIcalImport(db, feed, []); // event removed upstream
  assert.equal(roomTypeAvailability(db, std, "2030-03-10", "2030-03-12").min_available, 1);
});

test("iCal sync fetches feeds and records errors without crashing", async () => {
  const { db, std } = hotel(1);
  addIcalFeed(db, OWNER, { room_type_id: std, name: "Ok", direction: "import", url: "https://example.test/ok.ics" });
  addIcalFeed(db, OWNER, { room_type_id: std, name: "Bad", direction: "import", url: "https://example.test/bad.ics" });
  const fake = async (url) => url.endsWith("ok.ics")
    ? { ok: true, text: async () => "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART;VALUE=DATE:20300320\r\nDTEND;VALUE=DATE:20300321\r\nEND:VEVENT\r\nEND:VCALENDAR" }
    : { ok: false, status: 503 };
  const res = await syncIcalFeeds(db, fake);
  assert.equal(res.find((r) => r.feed === "Ok").upserted, 1);
  assert.match(res.find((r) => r.feed === "Bad").error, /503/);
  assert.match(db.prepare("SELECT last_error FROM ical_feeds WHERE name = 'Bad'").get().last_error, /503/);
});

test("channel inbound: signed create is idempotent, modify and cancel work, bad signature rejected, inventory is never exceeded", () => {
  const { db, std } = hotel(1);
  setSetting(db, "channel_inbound_secret", "chan_secret");
  const body = JSON.stringify({ action: "create", external_ref: "BKG-1", source: "booking.com", room_type_id: std, guest_name: "Ota Guest", check_in: "2030-03-10", check_out: "2030-03-12", rate_per_night: 9000 });
  assert.equal(code(() => handleChannelReservation(db, body, "00")), "bad_signature");
  const a = handleChannelReservation(db, body, sign("chan_secret", body));
  assert.equal(a.status, "created");
  assert.equal(handleChannelReservation(db, body, sign("chan_secret", body)).status, "duplicate");
  const other = JSON.stringify({ action: "create", external_ref: "BKG-2", source: "booking.com", room_type_id: std, guest_name: "Second", check_in: "2030-03-10", check_out: "2030-03-11" });
  assert.equal(code(() => handleChannelReservation(db, other, sign("chan_secret", other))), "no_availability");
  const mod = JSON.stringify({ action: "modify", external_ref: "BKG-1", check_out: "2030-03-13" });
  handleChannelReservation(db, mod, sign("chan_secret", mod));
  assert.equal(getReservation(db, a.reservation_id).check_out, "2030-03-13");
  const cancel = JSON.stringify({ action: "cancel", external_ref: "BKG-1" });
  assert.equal(handleChannelReservation(db, cancel, sign("chan_secret", cancel)).status, "cancelled");
  assert.equal(sourceReport(db, D, "2030-03-31").length, 0); // nothing posted yet
});

test("outbox: availability updates are signed and posted; failures are retried then marked failed", async () => {
  const { db } = hotel(1);
  setSetting(db, "channel_webhook_url", "https://cm.example.test/hook"); setSetting(db, "channel_inbound_secret", "k");
  queueAvailabilityUpdate(db, D, "2030-03-10");
  let seen;
  const ok = async (url, init) => { seen = { url, init }; return { ok: true }; };
  assert.deepEqual(await flushOutbox(db, ok), { sent: 1, failed: 0 });
  assert.equal(seen.init.headers["x-signature"], sign("k", seen.init.body));
  assert.equal(JSON.parse(seen.init.body).data.room_types[0].nights.length, 6);
  queueAvailabilityUpdate(db, D, "2030-03-10");
  const bad = async () => ({ ok: false, status: 500 });
  for (let i = 0; i < 5; i++) await flushOutbox(db, bad);
  assert.equal(db.prepare("SELECT status FROM channel_outbox ORDER BY id DESC LIMIT 1").get().status, "failed");
});

test("messages: stored with click-to-send links when no provider; posted and signed when a provider is configured; never duplicated", async () => {
  const { db, std } = hotel(2);
  setSetting(db, "public_base_url", "https://hotel.example.test");
  const r = book(db, std, D, "2030-03-06", { email: "anita@example.test", phone: "+91 98765 43210" });
  assert.equal(queueTemplate(db, r.id, "booking_confirmation").length, 2);
  assert.equal(queueTemplate(db, r.id, "booking_confirmation").length, 0); // idempotent
  const list = listMessages(db);
  const wa = list.find((m) => m.channel === "whatsapp");
  assert.equal(wa.status, "manual"); assert.match(wa.manual_link, /^https:\/\/wa\.me\/919876543210\?text=/);
  assert.match(wa.body, /checkin\.html\?t=[a-f0-9]{32}/); assert.match(wa.body, /Reference: R000001/);
  setSetting(db, "message_webhook_url", "https://msg.example.test/send"); setSetting(db, "message_webhook_secret", "m");
  const r2 = book(db, std, D, "2030-03-06", { email: "b@example.test" });
  queueTemplate(db, r2.id, "booking_confirmation");
  const calls = [];
  const out = await flushMessages(db, async (u, init) => { calls.push(init); return { ok: true }; });
  assert.equal(out.sent, 1); assert.equal(calls[0].headers["x-signature"], sign("m", calls[0].body));
  setSetting(db, "messages_enabled", "0");
  assert.equal(queueTemplate(db, r2.id, "thank_you").length, 0);
  setSetting(db, "messages_enabled", "1");
  assert.equal(queuePreArrival(db).queued, 0);
});

const acode = async (fn) => { try { await fn(); return null; } catch (e) { return e.code ?? "error"; } };
test("public booking: off by default, validates, respects restrictions and inventory, throttled; pre-check-in updates the guest with consent", async () => {
  const { db, std } = hotel(1);
  assert.equal(code(() => publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" })), "not_found");
  setSetting(db, "online_booking_enabled", "1"); setSetting(db, "online_hold_minutes", "0");
  const av = publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" });
  assert.equal(av.options.length, 1); assert.equal(av.options[0].total, 20000);
  assert.equal(await acode(() => publicBook(db, { room_type_id: std, guest_name: "A", check_in: "2030-03-10", check_out: "2030-03-12" }, "1.1.1.1")), "bad_request");
  const done = await publicBook(db, { room_type_id: std, guest_name: "Web Guest", email: "web@example.test", check_in: "2030-03-10", check_out: "2030-03-12", accept_terms: true }, "2.2.2.2");
  assert.match(done.code, /^R\d{6}$/);
  assert.equal(publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" }).options.length, 0); // sold out
  assert.equal(getReservation(db, 1).source, "website");
  const pc = getPrecheckin(db, done.checkin_token);
  assert.equal(pc.guest.name, "Web Guest"); assert.equal(pc.completed, false);
  assert.equal(code(() => submitPrecheckin(db, done.checkin_token, { nationality: "India" })), "bad_request"); // consent required
  submitPrecheckin(db, done.checkin_token, { consent: true, name: "Web Guest", nationality: "India", id_type: "Aadhaar", id_number: "XXXX-1234", signature: "data:image/png;base64,iVBORw0KGgo=" });
  assert.equal(db.prepare("SELECT nationality FROM guests WHERE id = 1").get().nationality, "India");
  assert.ok(db.prepare("SELECT consent_at FROM guests WHERE id = 1").get().consent_at);
  assert.equal(code(() => submitPrecheckin(db, done.checkin_token, { consent: true, signature: "javascript:alert(1)" })), "bad_request");
  assert.equal(code(() => getPrecheckin(db, "nope")), "not_found");
  for (let i = 0; i < 10; i++) await acode(() => publicBook(db, { room_type_id: std, guest_name: "Spam", email: "s@example.test", check_in: "2030-04-01", check_out: "2030-04-02", accept_terms: true }, "9.9.9.9"));
  assert.equal(await acode(() => publicBook(db, { room_type_id: std, guest_name: "Spam", email: "s@example.test", check_in: "2030-04-05", check_out: "2030-04-06", accept_terms: true }, "9.9.9.9")), "throttled");
});

test("hosted mode: one isolated database per hotel, chosen by host name; invalid or unknown hotels are rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "tenants-"));
  provisionTenant(dir, "sunrise", { hotelName: "Sunrise Inn", ownerPassword: "correct-horse-1" });
  provisionTenant(dir, "lakeview", { hotelName: "Lakeview", ownerPassword: "correct-horse-2" });
  assert.equal(code(() => provisionTenant(dir, "sunrise", { hotelName: "x", ownerPassword: "correct-horse-3" })), "conflict");
  assert.equal(code(() => provisionTenant(dir, "../etc", { hotelName: "x", ownerPassword: "correct-horse-3" })), "bad_slug");
  assert.equal(code(() => provisionTenant(dir, "admin", { hotelName: "x", ownerPassword: "correct-horse-3" })), "bad_slug");
  const pool = new TenantPool(dir, "stays.example.test");
  const a = pool.get("sunrise.stays.example.test:443"), b = pool.get("lakeview.stays.example.test");
  assert.equal(getSetting(a, "hotel_name"), "Sunrise Inn"); assert.equal(getSetting(b, "hotel_name"), "Lakeview");
  a.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Only in A', 1)").run();
  assert.equal(b.prepare("SELECT COUNT(*) c FROM room_types").get().c, 0); // isolated
  assert.equal(code(() => pool.get("ghost.stays.example.test")), "unknown_tenant");
  assert.equal(code(() => pool.get("evil.com")), "unknown_tenant");
  assert.ok(existsSync(join(dir, "sunrise.db")));
});

test("reports: GOP/GOPPAR/TRevPAR, source report, flash, invoice CSV with tax columns and formula-injection guard", () => {
  const { db, std } = hotel(2);
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp, components) VALUES ('room', 'VAT', 0, NULL, 1000, ?)").run(JSON.stringify([{ name: "VAT", share_bp: 10000 }]));
  const r = book(db, std, D, "2030-03-05", { source: "booking.com", guest_name: "=cmd|' /C calc'!A0", rate_per_night: 10000 });
  checkIn(db, OWNER, r.id, db.prepare("SELECT id FROM rooms WHERE number = '101'").get().id);
  postCharge(db, OWNER, { folio_id: r.folio_id, dept: "room", description: "Night", unit_amount: 10000 });
  postPayment(db, OWNER, { folio_id: r.folio_id, method: "cash", amount: 11000 }); closeFolioIfSettled(db, r.folio_id);
  db.prepare("INSERT INTO expenses (business_date, category, amount) VALUES (?, 'Utilities', 2000)").run(D);
  const s = summary(db, D, D);
  assert.equal(s.net_revenue, 10000); assert.equal(s.gross_operating_profit, 8000); assert.equal(s.goppar, 4000); assert.equal(s.trevpar, 5000);
  assert.equal(sourceReport(db, D, D)[0].source, "booking.com");
  assert.equal(flash(db, D).in_house_now, 1);
  const csv = invoicesCsv(db, "2000-01-01", "2999-12-31");
  assert.match(csv.split("\r\n")[0], /tax_VAT/); assert.match(csv, /'=cmd/); assert.match(csv, /INV-000001/);
  assert.equal(toCsv(["a"], [{ a: 'say "hi", ok' }]), 'a\r\n"say ""hi"", ok"\r\n');
});

test("HTTP: forced password change, 2FA login, documents, CSV export, public pages, signed webhooks, OpenAPI", async () => {
  const { db, std } = hotel(2);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  createUser(db, { username: "clerk", name: "Clerk", role: "front_desk", password: "correct-horse-2" });
  setSetting(db, "channel_inbound_secret", "chan_secret"); setSetting(db, "online_booking_enabled", "1");
  const server = createServer(createApp(db)).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, cookie, headers = {}, raw } = {}) => {
    const res = await fetch(base + path, { method, body: raw ?? (body && JSON.stringify(body)), headers: { ...(cookie && { cookie }), ...(method !== "GET" && !raw && { "x-hotel-csrf": "1" }), ...((body || raw) && { "content-type": "application/json" }), ...headers } });
    const type = res.headers.get("content-type") ?? "";
    return { res, json: type.includes("json") ? await res.json() : null, text: type.includes("json") ? null : await res.text() };
  };
  const login = async (u, p, otp) => { const r = await call("/api/login", { method: "POST", body: { username: u, password: p, otp } }); return { r, cookie: r.res.headers.get("set-cookie")?.split(";")[0] }; };
  try {
    const owner = (await login("boss", "correct-horse-1")).cookie;
    // password reset forces a change before anything else works
    const reset = await call("/api/users/2/reset-password", { method: "POST", cookie: owner });
    assert.equal(reset.res.status, 200); assert.ok(reset.json.temporary_password);
    const clerk1 = await login("clerk", reset.json.temporary_password);
    assert.equal(clerk1.r.json.user.must_change_password, true);
    assert.equal((await call("/api/rooms", { cookie: clerk1.cookie })).json.code, "password_change_required");
    assert.equal((await call("/api/me/password", { method: "POST", cookie: clerk1.cookie, body: { current: reset.json.temporary_password, password: "a-brand-new-pass" } })).res.status, 200);
    const clerk = (await login("clerk", "a-brand-new-pass")).cookie;
    assert.equal((await call("/api/rooms", { cookie: clerk })).res.status, 200);
    assert.equal((await call("/api/users/1/reset-password", { method: "POST", cookie: clerk })).res.status, 403);
    // 2FA
    const setup = (await call("/api/me/2fa/setup", { method: "POST", cookie: owner })).json;
    assert.equal((await call("/api/me/2fa/enable", { method: "POST", cookie: owner, body: { code: "000000" } })).res.status, 400);
    const now = Math.floor(Date.now() / 30000);
    assert.equal((await call("/api/me/2fa/enable", { method: "POST", cookie: owner, body: { code: hotp(setup.secret, now) } })).json.enabled, true);
    const noOtp = await login("boss", "correct-horse-1");
    assert.equal(noOtp.r.json.code, "otp_required");
    assert.equal((await login("boss", "correct-horse-1", "123456")).r.json.code, "bad_otp");
    assert.equal((await login("boss", "correct-horse-1", hotp(setup.secret, now))).r.res.status, 200);
    // booking -> invoice document -> CSV
    const made = (await call("/api/reservations", { method: "POST", cookie: owner, body: { room_type_id: std, guest_name: "Doc Guest", email: "d@example.test", check_in: D, check_out: "2030-03-05" } })).json;
    await call(`/api/folios/${made.folio_id}/charges`, { method: "POST", cookie: owner, body: { dept: "laundry", description: "Laundry", unit_amount: 500 } });
    const doc = await call(`/api/documents/invoice/${made.folio_id}`, { cookie: owner });
    assert.match(doc.res.headers.get("content-type"), /text\/html/); assert.match(doc.text, /Statement of account/);
    assert.equal((await call("/api/documents/invoice/999", { cookie: owner })).res.status, 404);
    const csvRes = await call(`/api/exports/payments?from=2000-01-01&to=2999-01-01`, { cookie: owner });
    assert.match(csvRes.res.headers.get("content-type"), /text\/csv/); assert.match(csvRes.text, /method/);
    assert.equal((await call("/api/exports/audit?from=2000-01-01&to=2999-01-01", { cookie: clerk })).res.status, 403);
    assert.equal((await call("/api/messages", { cookie: clerk })).json.length, 1); // one email confirmation (the guest gave no phone)
    // public
    const pub = await call(`/api/public/availability?from=2030-04-01&to=2030-04-03`);
    assert.equal(pub.res.status, 200); assert.equal(pub.json.options.length, 1);
    assert.equal((await call("/book.html")).res.status, 200); assert.equal((await call("/checkin.html")).res.status, 200);
    // webhook without CSRF header but with a valid signature
    const body = JSON.stringify({ action: "create", external_ref: "X1", room_type_id: std, guest_name: "Chan", check_in: "2030-04-10", check_out: "2030-04-11" });
    const hook = await call("/api/webhooks/channel", { method: "POST", raw: body, headers: { "x-signature": sign("chan_secret", body) } });
    assert.equal(hook.json.status, "created");
    assert.equal((await call("/api/webhooks/channel", { method: "POST", raw: body, headers: { "x-signature": "00" } })).res.status, 401);
    // iCal over HTTP
    const feed = (await call("/api/ical-feeds", { method: "POST", cookie: owner, body: { room_type_id: std, name: "Export", direction: "export" } })).json;
    const ics = await call(`/ical/${feed.token}.ics`);
    assert.match(ics.res.headers.get("content-type"), /text\/calendar/); assert.match(ics.text, /BEGIN:VCALENDAR/);
    // OpenAPI
    const api = (await call("/api/openapi.json", { cookie: owner })).json;
    assert.ok(api.paths["/api/reservations/{id}/move"].post); assert.ok(Object.keys(api.paths).length > 80);
  } finally { server.close(); }
});

test("login throttle (#6): per-user, per-IP and global limits persist in the DB, stay bounded, and hashing does not block the event loop", async () => {
  const { login, LOGIN_LIMITS } = await import("../src/auth.js");
  const { db } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  const code = async (fn) => { try { await fn(); return "ok"; } catch (e) { return e.code; } };
  // rotating usernames from one address is stopped by the per-IP limit, and a throttled request stores nothing
  for (let i = 0; i < LOGIN_LIMITS.ip; i++) assert.equal(await code(() => login(db, `ghost${i}`, "x", "9.9.9.9")), "unauthorized");
  assert.equal(await code(() => login(db, "boss", "correct-horse-1", "9.9.9.9")), "throttled");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM login_failures").get().c, LOGIN_LIMITS.ip);
  // per-user: five wrong passwords lock that name even from fresh addresses, and the lockout is audited
  for (let i = 0; i < LOGIN_LIMITS.user; i++) assert.equal(await code(() => login(db, "boss", "bad", `1.1.1.${i}`)), "unauthorized");
  assert.equal(await code(() => login(db, "boss", "correct-horse-1", "2.2.2.2")), "throttled");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'auth.lockout'").get().c, 1);
  // owner notification (#6): no address set means nothing queued; with one, exactly one email per lockout, no secrets in it
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE template = 'security_alert'").get().c, 0);
  setSetting(db, "security_alert_email", "owner@example.com");
  for (let i = 0; i < LOGIN_LIMITS.user + 2; i++) await code(() => login(db, "boss2", "bad-password-xyz", `7.7.7.${i}`));
  const mails = db.prepare("SELECT to_addr, body, status FROM messages WHERE template = 'security_alert'").all();
  assert.equal(mails.length, 1); assert.equal(mails[0].to_addr, "owner@example.com"); assert.match(mails[0].body, /boss2/); assert.doesNotMatch(mails[0].body, /bad-password-xyz/); assert.equal(mails[0].status, "manual");
  const { dashboard } = await import("../src/dashboard.js");
  assert.ok(dashboard(db, { id: 1, role: "owner" }).alerts.some((a) => /lockout/.test(a.text)), "owner sees it on the dashboard");
  assert.ok(!dashboard(db, { id: 2, role: "front_desk" }).alerts.some((a) => /lockout/.test(a.text)), "front desk does not");
  // the counters are in the database, so a restart (fresh process state) does not reset them
  assert.equal(db.prepare("SELECT COUNT(*) c FROM login_failures WHERE username = 'boss'").get().c, LOGIN_LIMITS.user);
  // old rows are pruned
  db.prepare("UPDATE login_failures SET ts = ts - 90000000").run();
  assert.equal(await code(() => login(db, "ghost", "x", "3.3.3.3")), "unauthorized");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM login_failures").get().c, 1);
  // success clears that user's failures; the event loop stays responsive while many hashes run
  const ticks = []; const t = setInterval(() => ticks.push(Date.now()), 5);
  const start = Date.now();
  await Promise.all(Array.from({ length: 8 }, (_, i) => code(() => login(db, "nobody" + i, "x", `4.4.4.${i}`))));
  clearInterval(t);
  const gaps = ticks.slice(1).map((v, i) => v - ticks[i]);
  assert.ok(ticks.length >= 3 && Math.max(...gaps) < 150, `event loop blocked: max gap ${Math.max(...gaps)}ms over ${Date.now() - start}ms`);
  assert.equal((await login(db, "boss", "correct-horse-1", "5.5.5.5")).user.username, "boss");
});

test("client address: X-Forwarded-For only from trusted proxies, right-most untrusted hop wins (#7)", async () => {
  const { clientIp } = await import("../src/server.js");
  const req = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff ? { "x-forwarded-for": xff } : {} });
  assert.equal(clientIp(req("8.8.8.8", "1.2.3.4"), ""), "8.8.8.8");
  assert.equal(clientIp(req("8.8.8.8", "1.2.3.4"), "10.0.0.1"), "8.8.8.8");
  assert.equal(clientIp(req("10.0.0.1", "6.6.6.6, 1.2.3.4"), "10.0.0.1"), "1.2.3.4"); // forged left entry ignored
  assert.equal(clientIp(req("::ffff:127.0.0.1", "1.2.3.4, 10.0.0.2"), "loopback,10.0.0.2"), "1.2.3.4");
  assert.equal(clientIp(req("10.0.0.1"), "10.0.0.1"), "10.0.0.1");
});

test("SSRF guard (#9): private, loopback, metadata and mapped addresses refused; size cap; credentials refused", async () => {
  const { isPrivateAddress, checkUrlSyntax, safeFetch } = await import("../src/safefetch.js");
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe"])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);
  for (const bad of ["http://169.254.169.254/latest/meta-data", "http://127.0.0.1:1996/api/backup", "http://localhost/x", "http://[::1]/", "file:///etc/passwd", "ftp://example.com/", "https://u:p@example.com/", "nonsense"])
    assert.throws(() => checkUrlSyntax(bad), (e) => e.status === 400, bad);
  assert.doesNotThrow(() => checkUrlSyntax("https://example.com/cal.ics"));
  // the fetch path refuses a private target before any connection, and a redirect into a private address
  await assert.rejects(() => safeFetch("http://127.0.0.1:9/"), (e) => e.code === "blocked_address");
  const { createServer } = await import("node:http");
  process.env.ALLOW_PRIVATE_URLS = "1"; // let the test server itself be reachable, then prove the redirect hop is still checked
  const srv = createServer((req, res) => { if (req.url === "/ok") { res.end("BEGIN:VCALENDAR"); } else if (req.url === "/big") { res.end("x".repeat(3_000_000)); } else { res.writeHead(302, { location: "http://169.254.169.254/" }); res.end(); } }).listen(0);
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    assert.equal(await (await safeFetch(base + "/ok")).text(), "BEGIN:VCALENDAR");
    await assert.rejects(() => safeFetch(base + "/big"), (e) => e.code === "too_large");
    delete process.env.ALLOW_PRIVATE_URLS;
    await assert.rejects(() => safeFetch(base + "/ok"), (e) => e.code === "blocked_address");
  } finally { delete process.env.ALLOW_PRIVATE_URLS; srv.close(); }
  // saving a feed or webhook with an internal URL is rejected
  const { db } = hotel(1);
  assert.throws(() => addIcalFeed(db, null, { room_type_id: 1, name: "x", direction: "import", url: "http://169.254.169.254/" }), /private or internal/);
});

test("online holds (#7): a held booking blocks inventory, expires and releases it, confirms once, is deduped by contact+name, capped per contact, and captcha is enforced when configured", async () => {
  const { publicConfirm, captcha } = await import("../src/public.js");
  const { expireHolds } = await import("../src/stays.js");
  const { db, std } = hotel(1);
  setSetting(db, "online_booking_enabled", "1");
  const book = (extra = {}, ip = "7.7.7.7") => publicBook(db, { room_type_id: std, guest_name: "Held Guest", email: "held@example.test", check_in: "2030-05-10", check_out: "2030-05-12", accept_terms: true, ...extra }, ip);
  const held = await book();
  assert.equal(held.confirmed, false); assert.ok(held.hold_expires_at);
  assert.equal(publicAvailability(db, { from: "2030-05-10", to: "2030-05-12" }).options.length, 0, "held booking blocks the last room");
  // an unconfirmed hold cannot be checked in
  assert.equal(code(() => checkIn(db, OWNER, 1)), "unconfirmed_hold");
  // expiry releases inventory even before the sweep runs, and the sweep cancels the booking
  db.prepare("UPDATE reservations SET hold_expires_at = ? WHERE id = 1").run(new Date(Date.now() - 1000).toISOString());
  assert.equal(publicAvailability(db, { from: "2030-05-10", to: "2030-05-12" }).options.length, 1);
  assert.equal(db.prepare("SELECT status FROM reservations WHERE id = 1").get().status, "cancelled");
  assert.equal(expireHolds(db), 0);
  assert.equal(await publicConfirm(db, held.checkin_token).catch((e) => e.code), "hold_expired");
  // confirm within time: firm, confirmation message queued once, idempotent
  setSetting(db, "messages_enabled", "1");
  const second = await book({ email: "held@example.test" });
  assert.equal(db.prepare("SELECT guest_id FROM reservations WHERE code = ?").get(second.code).guest_id, 1, "same contact and name reuses the profile");
  assert.equal((await publicConfirm(db, second.checkin_token)).confirmed, true);
  assert.equal((await publicConfirm(db, second.checkin_token)).confirmed, true);
  assert.equal(db.prepare("SELECT hold_expires_at FROM reservations WHERE code = ?").get(second.code).hold_expires_at, null);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE template = 'booking_confirmation'").get().c, 1);
  // same email, different name: a new profile (no one can attach to another person's record)
  const other = await book({ guest_name: "Someone Else", check_in: "2030-06-01", check_out: "2030-06-02" });
  assert.notEqual(db.prepare("SELECT guest_id FROM reservations WHERE code = ?").get(other.code).guest_id, 1);
  // per-contact cap of 3 open holds
  const d = (n) => ({ check_in: `2030-07-0${n}`, check_out: `2030-07-0${n + 1}`, email: "cap@example.test", guest_name: "Cap Guest" });
  for (const n of [1, 2, 3]) await book(d(n), "8.8.8." + n);
  assert.equal(await acode(() => book(d(4), "8.8.8.9")), "too_many_holds");
  // captcha: required when a secret is set, verified server-side
  setSetting(db, "turnstile_secret", "s3cret");
  assert.equal(await acode(() => book({ email: "c@example.test", guest_name: "Cap Tcha" }, "6.6.6.1")), "captcha_required");
  const real = captcha.verify; let seen;
  captcha.verify = async (sec, tok) => { seen = [sec, tok]; return tok === "good"; };
  assert.equal(await acode(() => book({ email: "c@example.test", guest_name: "Cap Tcha", captcha_token: "bad" }, "6.6.6.2")), "captcha_failed");
  assert.equal((await book({ email: "c@example.test", guest_name: "Cap Tcha", captcha_token: "good", check_in: "2030-08-01", check_out: "2030-08-02" }, "6.6.6.3")).confirmed, false);
  assert.deepEqual(seen, ["s3cret", "good"]); captcha.verify = real;
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'reservation.hold_expired'").get().c, 1);
});

test("backups (#8): private modes, AES-GCM encryption, tamper and wrong-key detection, retention, restore test, health, off-site", async () => {
  const { encryptFile, decryptFile, runBackup, backupHealth, privateDir, offsiteConfig } = await import("../src/backup.js");
  const { signV4 } = await import("../src/s3.js");
  const { statSync, readdirSync, writeFileSync, readFileSync } = await import("node:fs");
  const { db, std } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  book(db, std);
  const dir = join(mkdtempSync(join(tmpdir(), "bk2-")), "backups");
  // plain: private directory and file modes, nothing temporary left behind
  const plain = backupTo(db, dir, 3, { passphrase: "" });
  assert.equal(statSync(dir).mode & 0o777, 0o700); assert.equal(statSync(plain.file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).filter((f) => !/^hotel-.*\.db$/.test(f)), []);
  // encrypted: not readable as SQLite, restores with the right passphrase only, detects tampering
  const PASS = "correct horse battery staple";
  const encd = backupTo(db, dir, 3, { passphrase: PASS });
  assert.match(encd.file, /\.db\.enc$/); assert.equal(encd.encrypted, true); assert.equal(statSync(encd.file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(encd.file).includes("SQLite format 3"));
  assert.ok(!readFileSync(encd.file).includes("Boss"));
  assert.equal(verifyBackup(encd.file, PASS).ok, true);
  assert.match(verifyBackup(encd.file, "wrong passphrase entirely").error, /Wrong passphrase/);
  assert.match(verifyBackup(encd.file, "").error, /at least 12/);
  const bytes = readFileSync(encd.file); bytes[bytes.length - 40] ^= 1; const bad = join(dir, "tampered.db.enc"); writeFileSync(bad, bytes);
  assert.match(verifyBackup(bad, PASS).error, /Wrong passphrase, or the backup file is damaged/);
  const target = join(mkdtempSync(join(tmpdir(), "rs2-")), "r.db");
  assert.equal(restoreFrom(encd.file, target, { passphrase: PASS }).ok, true);
  assert.equal(openDb(target).prepare("SELECT COUNT(*) c FROM reservations").get().c, 1);
  // larger than one chunk round-trips (streaming path)
  const big = join(dir, "big.bin"), bigOut = join(dir, "big.out"); writeFileSync(big, Buffer.alloc(2_500_000, 7));
  encryptFile(big, big + ".enc", PASS); decryptFile(big + ".enc", bigOut, PASS); assert.ok(readFileSync(bigOut).equals(readFileSync(big)));
  // retention counts encrypted files too
  for (let i = 0; i < 4; i++) backupTo(db, dir, 3, { passphrase: PASS });
  assert.equal(readdirSync(dir).filter((f) => /^hotel-/.test(f)).length, 3);
  // health: never -> ok -> stale; failures are recorded
  const env = { BACKUP_DIR: dir, BACKUP_INTERVAL_HOURS: "24" };
  assert.equal(backupHealth(db, {}).status, "not_configured");
  assert.equal(backupHealth(db, env).status, "never");
  process.env.BACKUP_PASSPHRASE = PASS;
  const sent = [];
  const mock = createServer((req, res) => { sent.push({ url: req.url, auth: req.headers.authorization, hash: req.headers["x-amz-content-sha256"], len: 0 }); req.on("data", (c) => { sent.at(-1).len += c.length; }); req.on("end", () => { res.statusCode = req.url.includes("fail") ? 403 : 200; res.end("<Error/>"); }); }).listen(0);
  try {
    Object.assign(process.env, { BACKUP_DIR: dir, BACKUP_S3_ENDPOINT: `http://127.0.0.1:${mock.address().port}`, BACKUP_S3_BUCKET: "hotel-bk", BACKUP_S3_ACCESS_KEY: "AKID", BACKUP_S3_SECRET_KEY: "SECRET", BACKUP_S3_PREFIX: "site1/" });
    const ran = await runBackup(db);
    assert.equal(ran.ok, true); assert.equal(ran.offsite, true); assert.equal(ran.encrypted, true);
    assert.match(sent[0].url, /^\/hotel-bk\/site1\/hotel-\d{8}-\d{6}.*\.db\.enc$/); assert.match(sent[0].auth, /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(sent[0].len, statSync(ran.file).size);
    const h = backupHealth(db, process.env); assert.equal(h.status, "ok"); assert.equal(h.encrypted, true); assert.ok(h.offsite_ok_at); assert.equal(h.offsite_error, null);
    process.env.BACKUP_S3_PREFIX = "fail/";
    const failed = await runBackup(db); assert.equal(failed.ok, true); assert.equal(failed.offsite, false);
    assert.match(backupHealth(db, process.env).offsite_error, /HTTP 403/);
    // a failing snapshot is recorded and marks the backup stale
    process.env.BACKUP_DIR = "/proc/definitely/not/writable";
    const broken = await runBackup(db); assert.equal(broken.ok, false);
    assert.equal(backupHealth(db, process.env).status, "stale"); assert.ok(backupHealth(db, process.env).last_error);
    db.prepare("UPDATE settings SET value = '' WHERE key = 'backup_last_error'").run();
    db.prepare("UPDATE settings SET value = ? WHERE key = 'backup_last_ok_at'").run(new Date(Date.now() - 80 * 3600_000).toISOString());
    assert.equal(backupHealth(db, { ...process.env, BACKUP_DIR: dir }).status, "stale");
  } finally { for (const k of ["BACKUP_PASSPHRASE", "BACKUP_DIR", "BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY", "BACKUP_S3_SECRET_KEY", "BACKUP_S3_PREFIX"]) delete process.env[k]; mock.close(); }
  assert.equal(offsiteConfig({}), null);
  // SigV4 against the published AWS S3 documentation example (GET Object with a Range header)
  const v = signV4({ method: "GET", path: "/test.txt", headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "x-amz-date": "20130524T000000Z" },
    payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", amzDate: "20130524T000000Z" });
  assert.equal(v.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
});

test("sessions (#10): idle timeout, active-sessions list, revoke, sign-out-everywhere, password change, new-device alert, Secure cookie behind a trusted HTTPS proxy", async () => {
  const { login, userForToken, listSessions, revokeSession, revokeAllSessions, changePassword, deviceLabel } = await import("../src/auth.js");
  const { sessionCookie, isHttps } = await import("../src/server.js");
  const { db } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  db.prepare("UPDATE users SET email = 'boss@example.test' WHERE id = 1").run();
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1";
  assert.equal(deviceLabel(MAC), "Chrome on macOS"); assert.equal(deviceLabel(PHONE), "Safari on iOS");
  const a = await login(db, "boss", "correct-horse-1", "1.1.1.1", "", MAC);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'auth.new_device'").get().c, 0, "first device is not flagged");
  await login(db, "boss", "correct-horse-1", "1.1.1.2", "", MAC);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'auth.new_device'").get().c, 0, "same browser from a new address is not flagged");
  const b = await login(db, "boss", "correct-horse-1", "2.2.2.2", "", PHONE);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'auth.new_device'").get().c, 1);
  const mail = db.prepare("SELECT * FROM messages WHERE template = 'new_device'").get();
  assert.equal(mail.to_addr, "boss@example.test"); assert.match(mail.body, /Safari on iOS/); assert.equal(mail.status, "manual");
  // list: marks the current session, shows device and address
  const list = listSessions(db, 1, b.token);
  assert.equal(list.length, 3); assert.equal(list.filter((s) => s.current).length, 1); assert.equal(list.find((s) => s.current).device, "Safari on iOS");
  // revoke one session: only the owner of that session can
  const other = list.find((s) => !s.current);
  assert.throws(() => revokeSession(db, 999, other.id), /not found/);
  revokeSession(db, 1, other.id); assert.equal(listSessions(db, 1, b.token).length, 2);
  // idle timeout: untouched sessions expire, active ones are kept alive
  assert.ok(userForToken(db, a.token));
  db.prepare("UPDATE sessions SET last_seen_at = ?").run(Date.now() - 9 * 3600_000);
  assert.equal(userForToken(db, a.token), null);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sessions WHERE user_id = 1").get().c, 1, "the idle session was deleted, the phone session remains");
  // password change signs every OTHER device out; the caller's stays
  const c = await login(db, "boss", "correct-horse-1", "3.3.3.3", "", MAC), d = await login(db, "boss", "correct-horse-1", "4.4.4.4", "", MAC);
  await changePassword(db, 1, "correct-horse-1", "another-long-pass-2", c.token);
  assert.ok(userForToken(db, c.token)); assert.equal(userForToken(db, d.token), null);
  // sign out everywhere
  assert.ok(revokeAllSessions(db, 1) >= 1); assert.equal(userForToken(db, c.token), null);
  // cookie Secure rules
  const req = (over = {}) => ({ socket: { remoteAddress: "127.0.0.1", ...(over.tls && { encrypted: true }) }, headers: over.xfp ? { "x-forwarded-proto": over.xfp } : {} });
  const saved = process.env.COOKIE_SECURE, savedT = process.env.TRUST_PROXY; delete process.env.COOKIE_SECURE;
  try {
    process.env.TRUST_PROXY = "";
    assert.doesNotMatch(sessionCookie("t", req({ xfp: "https" })), /Secure/, "forwarded header is ignored without a trusted proxy");
    assert.match(sessionCookie("t", req({ tls: true })), /; Secure/);
    process.env.TRUST_PROXY = "loopback";
    assert.match(sessionCookie("t", req({ xfp: "https" })), /; Secure/);
    assert.doesNotMatch(sessionCookie("t", req({ xfp: "http" })), /Secure/);
    assert.equal(isHttps({ socket: { remoteAddress: "8.8.8.8" }, headers: { "x-forwarded-proto": "https" } }), false, "untrusted peer cannot claim HTTPS");
    process.env.COOKIE_SECURE = "1"; assert.match(sessionCookie("t", req()), /; Secure/);
    process.env.COOKIE_SECURE = "0"; assert.doesNotMatch(sessionCookie("t", req({ tls: true })), /Secure/);
    assert.match(sessionCookie("", req()), /Max-Age=0/);
  } finally { saved === undefined ? delete process.env.COOKIE_SECURE : (process.env.COOKIE_SECURE = saved); savedT === undefined ? delete process.env.TRUST_PROXY : (process.env.TRUST_PROXY = savedT); }
});

test("audit log (#11): append-only, hash chain detects edits, existing rows are chained on upgrade, settings changes record before/after without secrets, tax rules are soft-deleted", async () => {
  const { verifyAuditChain, audit } = await import("../src/db.js");
  const { db } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  audit(db, 1, "test.one", "thing", 1, "a"); audit(db, 1, "test.two", "thing", 2, { x: 1 });
  const v = verifyAuditChain(db); assert.equal(v.ok, true); assert.ok(v.rows >= 2); assert.match(v.head, /^[0-9a-f]{64}$/);
  // triggers: no UPDATE, no DELETE
  assert.throws(() => db.prepare("UPDATE audit_log SET detail = 'x' WHERE id = 1").run(), /append-only/);
  assert.throws(() => db.prepare("DELETE FROM audit_log WHERE id = 1").run(), /append-only/);
  // someone with raw database access drops the triggers and edits a row: the chain shows exactly where
  db.exec("DROP TRIGGER trg_audit_no_update");
  db.prepare("UPDATE audit_log SET detail = 'tampered' WHERE action = 'test.one'").run();
  const bad = verifyAuditChain(db); assert.equal(bad.ok, false); assert.equal(bad.broken_at, db.prepare("SELECT id FROM audit_log WHERE action = 'test.one'").get().id);
  // upgrade path: rows written before migration 7 get chained
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  const d2 = openDb(join(dir, "g.db"));
  d2.exec("DROP TRIGGER trg_audit_no_update; DROP TRIGGER trg_audit_no_delete; ALTER TABLE audit_log DROP COLUMN prev_hash; ALTER TABLE audit_log DROP COLUMN hash; ALTER TABLE tax_rules DROP COLUMN deleted_at; ALTER TABLE users DROP COLUMN role_id; DROP TABLE roles; DROP TABLE approvals; ALTER TABLE payroll_runs DROP COLUMN created_by; DROP TABLE guest_signatures; DROP INDEX idx_guests_passport_idx; ALTER TABLE guests DROP COLUMN passport_idx; DROP TABLE guest_not_duplicates; DROP TABLE guest_merges; ALTER TABLE rate_plans DROP COLUMN cancel_free_hours; ALTER TABLE rate_plans DROP COLUMN cancel_fee_kind; ALTER TABLE rate_plans DROP COLUMN cancel_fee_value; ALTER TABLE rate_plans DROP COLUMN noshow_fee_kind; ALTER TABLE rate_plans DROP COLUMN noshow_fee_value; ALTER TABLE rate_plans DROP COLUMN deposit_bp; ALTER TABLE rate_plans DROP COLUMN deposit_due_hours; DROP TABLE promo_codes; DROP INDEX idx_res_promo; ALTER TABLE reservations DROP COLUMN promo_code; DROP TRIGGER trg_quota_rooms; DROP TRIGGER trg_quota_users; ALTER TABLE rooms DROP COLUMN features; ALTER TABLE reservations DROP COLUMN prefs; DROP TABLE room_connections; DROP INDEX idx_res_group; ALTER TABLE reservations DROP COLUMN group_id; DROP TABLE group_routes; DROP TABLE group_deposits; ALTER TABLE room_groups DROP COLUMN quoted_at; ALTER TABLE room_groups DROP COLUMN attrition_bp; ALTER TABLE room_groups DROP COLUMN attrition_charge_bp; ALTER TABLE room_groups DROP COLUMN attrition_posted_at; ALTER TABLE room_groups DROP COLUMN contract_terms; ALTER TABLE room_groups DROP COLUMN deposit_remind_days; ALTER TABLE room_groups DROP COLUMN auto_release_unpaid; ALTER TABLE room_groups DROP COLUMN release_grace_days; DROP TABLE room_group_blocks; DROP TABLE room_groups; DROP TABLE channel_issues; DROP TABLE channex_sent; DROP TABLE channex_rates; DROP TABLE channex_rooms; DROP INDEX idx_res_booking_ref; ALTER TABLE reservations DROP COLUMN booking_ref; ALTER TABLE packages DROP COLUMN online; DROP TRIGGER trg_terms_log_no_delete; DROP TRIGGER trg_terms_log_no_update; DROP TABLE booking_terms_log; DROP TABLE booking_instalments; DROP TABLE rate_edits; DROP INDEX idx_account_rates; DROP TABLE account_rates; ALTER TABLE payment_requests DROP COLUMN unposted; ALTER TABLE payment_requests DROP COLUMN resolved_at; ALTER TABLE payment_requests DROP COLUMN resolved_note; ALTER TABLE payment_requests DROP COLUMN provider_ref; ALTER TABLE payment_requests DROP COLUMN refunded; ALTER TABLE reservations DROP COLUMN policy_json; ALTER TABLE night_audits DROP COLUMN closing_folios; ALTER TABLE night_audits DROP COLUMN closing_city; DROP TRIGGER trg_consent_no_delete; DROP TRIGGER trg_consent_no_update; DROP INDEX idx_consent_guest; DROP TABLE consent_events; DROP TABLE guest_companions; ALTER TABLE guests DROP COLUMN tags; ALTER TABLE guests DROP COLUMN room_prefs; DROP TABLE los_tiers; ALTER TABLE room_types DROP COLUMN included_adults; ALTER TABLE room_types DROP COLUMN included_children; ALTER TABLE room_types DROP COLUMN extra_adult_rate; ALTER TABLE room_types DROP COLUMN extra_child_rate; DROP TABLE fee_tiers; DROP TABLE reservation_packages; DROP TABLE rate_plan_packages; DROP TABLE packages; PRAGMA user_version = 6");
  d2.prepare("INSERT INTO audit_log (ts, action, entity) VALUES ('2026-01-01T00:00:00Z', 'legacy.row', 'x')").run();
  d2.close();
  const d3 = openDb(join(dir, "g.db"));
  assert.equal(verifyAuditChain(d3).ok, true); assert.ok(d3.prepare("SELECT COUNT(*) c FROM audit_log WHERE hash IS NULL").get().c === 0);
  assert.throws(() => d3.prepare("DELETE FROM audit_log").run(), /append-only/);
  // HTTP: settings before/after, secret masking, tax rule soft delete, rate plan deactivate, verify endpoint
  const server = createServer(createApp(db)).listen(0), base = `http://127.0.0.1:${server.address().port}`;
  try {
    const call = async (path, { method = "GET", body, cookie } = {}) => { const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) } }); return { res: r, json: await r.json().catch(() => null) }; };
    const lg = await call("/api/login", { method: "POST", body: { username: "boss", password: "correct-horse-1" } });
    const cookie = lg.res.headers.get("set-cookie").split(";")[0];
    db.exec("CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END");
    await call("/api/settings", { method: "PUT", cookie, body: { hotel_name: "Renamed Inn", channel_inbound_secret: "super-secret-value" } });
    const rows = db.prepare("SELECT detail FROM audit_log WHERE action = 'settings.update' ORDER BY id").all().map((r) => JSON.parse(r.detail));
    assert.deepEqual(rows[0], { from: "My Hotel", to: "Renamed Inn" });
    assert.deepEqual(rows[1], { changed: true });
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT detail FROM audit_log").all()), /super-secret-value/);
    const rule = (await call("/api/tax-rules", { method: "POST", cookie, body: { dept: "room", name: "GST", rate_bp: 1200 } })).json.id;
    assert.equal((await call(`/api/tax-rules/${rule}`, { method: "DELETE", cookie })).res.status, 200);
    assert.equal((await call(`/api/tax-rules/${rule}`, { method: "DELETE", cookie })).res.status, 404);
    assert.equal((await call("/api/tax-rules", { cookie })).json.some((r) => r.id === rule), false);
    assert.ok(db.prepare("SELECT deleted_at FROM tax_rules WHERE id = ?").get(rule).deleted_at, "row is kept");
    assert.equal(db.prepare("SELECT detail FROM audit_log WHERE action = 'tax_rule.delete'").get().detail.includes('"rate_bp":1200'), true);
    const plan = (await call("/api/rate-plans", { method: "POST", cookie, body: { code: "NR", name: "Non-refundable", adjust_type: "percent_bp", adjust_value: 9000, refundable: false } })).json.id;
    assert.equal((await call(`/api/rate-plans/${plan}/active`, { method: "PUT", cookie, body: { active: false } })).json.active, false);
    assert.equal(db.prepare("SELECT active FROM rate_plans WHERE id = ?").get(plan).active, 0);
    const ver = (await call("/api/audit-log/verify", { cookie })).json; // this database was tampered with above, so the endpoint must say so
    assert.equal(ver.ok, false); assert.equal(ver.broken_at, bad.broken_at);
  } finally { server.close(); }
});

test("ops (#13): /healthz and /readyz, server limits, graceful shutdown closes the listener and the database; SIGTERM exits 0", async () => {
  const { startServer } = await import("../src/server.js");
  const { spawn } = await import("node:child_process");
  const { db } = hotel(1);
  const { server, shutdown } = await startServer(db, { port: 0, log: { error() {} } });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal(server.headersTimeout, 15000); assert.equal(server.requestTimeout, 30000);
  const hz = await fetch(base + "/healthz"); assert.equal(hz.status, 200); assert.deepEqual(await hz.json(), { status: "ok" });
  assert.equal((await fetch(base + "/readyz")).status, 200);
  assert.equal((await fetch(base + "/healthz", { method: "POST", headers: { "x-hotel-csrf": "1" } })).status, 404, "health endpoints are GET only");
  await shutdown();
  assert.equal(server.listening, false);
  assert.throws(() => db.prepare("SELECT 1").get(), /not open|closed/i);
  // readiness fails when the database is gone
  const { createApp } = await import("../src/server.js");
  const s2 = createServer(createApp(db)).listen(0);
  try { assert.equal((await fetch(`http://127.0.0.1:${s2.address().port}/readyz`)).status, 503); } finally { s2.close(); }
  // a real process: SIGTERM -> clean exit 0
  const dir = mkdtempSync(join(tmpdir(), "sig-"));
  const child = spawn(process.execPath, ["src/server.js"], { env: { ...process.env, PORT: "0", DB_PATH: join(dir, "h.db"), ADMIN_PASSWORD: "", BACKUP_DIR: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += d));
  const started = Date.now(); while (!/listening/.test(out) && Date.now() - started < 8000) await new Promise((r) => setTimeout(r, 50));
  assert.match(out, /listening/, out);
  const exited = new Promise((r) => child.on("exit", (c, sig) => r({ c, sig })));
  child.kill("SIGTERM");
  const res = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 8000))]);
  assert.notEqual(res, "timeout"); assert.equal(res.c, 0);
});

test("business day (#14): time zone, local business date, checklist, scheduled audit, blocked audit, guarded reopen with re-run", async () => {
  const { localNow, validTimezone, applyTimezone, preAuditChecklist, autoAuditTick, reopenLastAudit, closeBusinessDay } = await import("../src/nightaudit.js");
  const { openOrder } = await import("../src/restaurant.js");
  const { folioBalance } = await import("../src/billing.js");
  const { db, std } = hotel(2);
  // zone helpers
  assert.equal(validTimezone("Asia/Kolkata"), true); assert.equal(validTimezone("Mars/Base"), false); assert.equal(validTimezone(""), false);
  assert.deepEqual(localNow("Asia/Kolkata", new Date("2030-03-05T20:40:00Z")), { date: "2030-03-06", time: "02:10" });
  assert.deepEqual(localNow("America/Los_Angeles", new Date("2030-03-05T05:00:00Z")), { date: "2030-03-04", time: "21:00" });
  assert.equal(localNow("Europe/Madrid", new Date("2030-03-31T00:30:00Z")).time, "01:30"); // before the spring change
  assert.equal(localNow("Europe/Madrid", new Date("2030-03-31T01:30:00Z")).time, "03:30"); // 02:00-03:00 does not exist
  assert.throws(() => applyTimezone(db, OWNER, "Mars/Base"), /Unknown time zone/);
  // before any audit or posting, setting the zone moves the business date to the local date
  const mv = applyTimezone(db, OWNER, "Asia/Kolkata");
  assert.equal(mv.business_date_moved?.to, localNow("Asia/Kolkata").date);
  setSetting(db, "business_date", "2030-03-05"); // back to a fixed test date
  // a guest in house
  const r = book(db, std, "2030-03-05", "2030-03-09"); checkIn(db, OWNER, r.id, 1);
  assert.equal(autoAuditTick(db, new Date("2030-03-05T20:40:00Z")).reason, "disabled");
  setSetting(db, "auto_audit_enabled", "1"); setSetting(db, "auto_audit_time", "02:00");
  assert.equal(autoAuditTick(db, new Date("2030-03-05T20:20:00Z")).reason, "not due"); // 01:50 local on the 6th
  assert.equal(autoAuditTick(db, new Date("2030-03-05T10:00:00Z")).reason, "not due"); // 15:30 local on the 5th: same day
  // a blocker (open restaurant order) holds the audit, is reported once, and clears when resolved
  const table = Number(db.prepare("INSERT INTO dining_tables (name, seats) VALUES ('T1', 2)").run().lastInsertRowid);
  const order = openOrder(db, OWNER, { table_id: table, covers: 2 });
  const chk = preAuditChecklist(db); assert.equal(chk.ready, false); assert.equal(chk.items[0].key, "open_orders");
  assert.equal(autoAuditTick(db, new Date("2030-03-05T20:40:00Z")).reason, "blocked");
  autoAuditTick(db, new Date("2030-03-05T20:41:00Z"));
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'night_audit.auto_blocked'").get().c, 1);
  assert.match(getSetting(db, "auto_audit_last_error"), /open restaurant order/);
  db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").run(order.id ?? order);
  // due: runs once, moves the date, posts one night, and does not run again
  const ran = autoAuditTick(db, new Date("2030-03-05T20:42:00Z"));
  assert.equal(ran.ran, true); assert.equal(ran.new_business_date, "2030-03-06"); assert.equal(ran.rooms_posted, 1);
  assert.equal(getSetting(db, "auto_audit_last_error"), "");
  assert.equal(autoAuditTick(db, new Date("2030-03-05T20:43:00Z")).reason, "not due");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'night_audit.auto'").get().c, 1);
  // catch-up: two days behind runs immediately, regardless of the time of day
  assert.equal(autoAuditTick(db, new Date("2030-03-07T18:00:00Z")).ran, true); // 23:30 local on the 7th: the 6th is due
  // reopen: guarded
  assert.equal(code(() => reopenLastAudit(db, OWNER, "no")), "bad_request");
  const folio = r.folio_id, before = folioBalance(db, folio);
  const nights = db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE folio_id = ? AND dept = 'room' AND reverses_id IS NULL").get(folio).c;
  assert.equal(nights, 2);
  const reopened = reopenLastAudit(db, OWNER, "posted before a rate correction");
  assert.equal(reopened.reversed_lines, 1); assert.equal(getSetting(db, "business_date"), "2030-03-06");
  assert.equal(folioBalance(db, folio), before - 10000, "one night reversed");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM night_audits").get().c, 1);
  // the same night can be audited again and is charged exactly once
  const again = runNightAuditFor(db);
  assert.equal(again.rooms_posted, 1);
  const net = db.prepare("SELECT COALESCE(SUM(amount), 0) a FROM folio_lines WHERE folio_id = ? AND dept = 'room'").get(folio).a;
  assert.equal(net, 20000, "two nights net, not three");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'night_audit.reopen'").get().c, 1);
  // can't reopen when activity exists on the new day, or when the night is on a closed folio
  postCharge(db, OWNER, { folio_id: folio, dept: "laundry", description: "Laundry", unit_amount: 500 });
  assert.equal(code(() => reopenLastAudit(db, OWNER, "should be refused")), "activity_since");
  function runNightAuditFor(d) { return closeBusinessDay(d, OWNER); }
});

test("custom roles (#15): permission matrix, immediate effect, no escalation, assignment, in-use guard, audit", async () => {
  const { can, PERMISSION_KEYS } = await import("../src/auth.js");
  const { db } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  createUser(db, { username: "clerk", name: "Clerk", role: "front_desk", password: "correct-horse-2" });
  assert.equal(can("front_desk", "stays"), true); assert.equal(can({ role: "front_desk", perms: ["folio.read"] }, "stays"), false, "custom list replaces the built-in set");
  assert.equal(can({ role: "front_desk", perms: ["folio.read"] }, "folio.read"), true);
  assert.equal(can({ role: "front_desk", perms: ["folio"] }, "folio.read"), true, "folio implies folio.read");
  assert.equal(can({ role: "front_desk", perms: ["folio"] }, "folio.reverse"), false);
  assert.equal(can({ role: "manager", perms: ["stays"] }, "setup"), false);
  const server = createServer(createApp(db)).listen(0), base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, cookie } = {}) => { const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) } }); return { res: r, json: await r.json().catch(() => null) }; };
  const lg = async (u, p) => (await call("/api/login", { method: "POST", body: { username: u, password: p } })).res.headers.get("set-cookie").split(";")[0];
  try {
    const owner = await lg("boss", "correct-horse-1"), clerk = await lg("clerk", "correct-horse-2");
    assert.equal((await call("/api/roles", { cookie: clerk })).res.status, 403, "only the owner manages roles");
    const bad = [{ name: "x", base_role: "front_desk", permissions: ["stays"] }, { name: "Night", base_role: "owner", permissions: ["stays"] }, { name: "Night", base_role: "front_desk", permissions: ["*"] }, { name: "Night", base_role: "front_desk", permissions: [] }, { name: "manager", base_role: "front_desk", permissions: ["stays"] }];
    for (const b of bad) assert.equal((await call("/api/roles", { method: "POST", cookie: owner, body: b })).res.status, 400, JSON.stringify(b));
    const mk = await call("/api/roles", { method: "POST", cookie: owner, body: { name: "Night auditor", base_role: "front_desk", permissions: ["night_audit", "folio.read", "stays.read", "rooms.read"] } });
    assert.equal(mk.res.status, 200);
    assert.equal((await call("/api/roles", { method: "POST", cookie: owner, body: { name: "night AUDITOR", base_role: "front_desk", permissions: ["stays"] } })).res.status, 409);
    const rid = mk.json.id;
    assert.equal((await call("/api/users/2", { method: "PATCH", cookie: owner, body: { role_id: rid } })).res.status, 200);
    assert.equal(db.prepare("SELECT role FROM users WHERE id = 2").get().role, "front_desk");
    // the existing session changes at once: can run the audit and read, can no longer create bookings
    assert.equal((await call("/api/night-audit/checklist", { cookie: clerk })).res.status, 200);
    assert.equal((await call("/api/reservations", { method: "POST", cookie: clerk, body: { room_type_id: 1, guest_name: "X Y", check_in: D, check_out: "2030-03-06" } })).res.status, 403);
    assert.equal((await call("/api/me", { cookie: clerk })).json.user.role_name, "Night auditor");
    assert.equal((await call("/api/users", { cookie: clerk })).res.status, 403);
    // widening the role takes effect immediately; deleting while in use is refused
    assert.equal((await call(`/api/roles/${rid}`, { method: "PUT", cookie: owner, body: { name: "Night auditor", base_role: "front_desk", permissions: ["stays", "night_audit"] } })).res.status, 200);
    assert.notEqual((await call("/api/reservations", { method: "POST", cookie: clerk, body: { room_type_id: 1, guest_name: "X Y", check_in: D, check_out: "2030-03-06" } })).res.status, 403);
    assert.equal((await call(`/api/roles/${rid}`, { method: "DELETE", cookie: owner })).res.status, 409);
    // back to a built-in role frees the custom one
    await call("/api/users/2", { method: "PATCH", cookie: owner, body: { role: "front_desk" } });
    assert.equal(db.prepare("SELECT role_id FROM users WHERE id = 2").get().role_id, null);
    assert.equal((await call(`/api/roles/${rid}`, { method: "DELETE", cookie: owner })).res.status, 200);
    assert.deepEqual(db.prepare("SELECT action FROM audit_log WHERE action LIKE 'role.%' ORDER BY id").all().map((r) => r.action), ["role.create", "role.update", "role.delete"]);
    assert.ok(PERMISSION_KEYS.includes("approve"));
  } finally { server.close(); }
});

test("four-eyes approvals (#15): requests via 202, other person decides, never self-approve, discounts, reversals above a limit, rate override, tax rules, payroll finalize", async () => {
  const { db, std } = hotel(2);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  createUser(db, { username: "mgr", name: "Manager", role: "manager", password: "correct-horse-2" });
  createUser(db, { username: "clerk", name: "Clerk", role: "front_desk", password: "correct-horse-3" });
  const { createServer: cs } = await import("node:http");
  const server = cs(createApp(db)).listen(0), base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, cookie } = {}) => { const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) } }); return { res: r, json: await r.json().catch(() => null) }; };
  const lg = async (u, p) => (await call("/api/login", { method: "POST", body: { username: u, password: p } })).res.headers.get("set-cookie").split(";")[0];
  try {
    const boss = await lg("boss", "correct-horse-1"), mgr = await lg("mgr", "correct-horse-2"), clerk = await lg("clerk", "correct-horse-3");
    const res = (await call("/api/reservations", { method: "POST", cookie: boss, body: { room_type_id: std, guest_name: "Pat Guest", check_in: D, check_out: "2030-03-07" } })).json;
    await call(`/api/reservations/${res.id}/check-in`, { method: "POST", cookie: boss, body: { room_id: 1 } });
    await call(`/api/folios/${res.folio_id}/charges`, { method: "POST", cookie: boss, body: { dept: "room", description: "Room", unit_amount: 10000 } });
    // discount above the desk limit: 202 + request; nothing posted until approved
    const lines = () => db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE folio_id = ?").get(res.folio_id).c;
    const n0 = lines();
    const d = await call(`/api/folios/${res.folio_id}/discount`, { method: "POST", cookie: clerk, body: { amount: 3000, reason: "loyal guest" } });
    assert.equal(d.res.status, 202); assert.equal(d.json.code, "approval_required"); assert.ok(d.json.approval_id);
    assert.equal(lines(), n0);
    const again = await call(`/api/folios/${res.folio_id}/discount`, { method: "POST", cookie: clerk, body: { amount: 3000, reason: "loyal guest" } });
    assert.equal(again.json.approval_id, d.json.approval_id, "the same request is not queued twice");
    // visibility: the clerk sees only their own; approvers see all and a count on the dashboard
    assert.equal((await call("/api/approvals", { cookie: clerk })).json.length, 1);
    assert.equal((await call("/api/approvals", { cookie: clerk })).json[0].can_decide, false);
    assert.equal((await call(`/api/approvals/${d.json.approval_id}/approve`, { method: "POST", cookie: clerk })).res.status, 403, "no approve permission");
    assert.ok((await call("/api/dashboard", { cookie: mgr })).json.alerts.some((a) => /waiting for your approval/.test(a.text)));
    // reject needs a reason; approve posts it, recorded against the approver, and the request is closed
    assert.equal((await call(`/api/approvals/${d.json.approval_id}/reject`, { method: "POST", cookie: mgr, body: {} })).res.status, 400);
    const ok = await call(`/api/approvals/${d.json.approval_id}/approve`, { method: "POST", cookie: mgr, body: { note: "ok" } });
    assert.equal(ok.res.status, 200); assert.equal(lines(), n0 + 1);
    assert.equal(db.prepare("SELECT posted_by FROM folio_lines ORDER BY id DESC LIMIT 1").get().posted_by, 2, "manager is the poster");
    assert.equal((await call(`/api/approvals/${d.json.approval_id}/approve`, { method: "POST", cookie: mgr })).res.status, 409, "decided once");
    // rejection posts nothing
    const d2 = (await call(`/api/folios/${res.folio_id}/discount`, { method: "POST", cookie: clerk, body: { amount: 4000, reason: "complaint" } })).json;
    assert.equal((await call(`/api/approvals/${d2.approval_id}/reject`, { method: "POST", cookie: mgr, body: { note: "too much" } })).json.status, "rejected");
    assert.equal(lines(), n0 + 1);
    // owner and manager are not asked; a manager who raises it themself cannot approve it either (custom role without approve)
    const own = await call(`/api/folios/${res.folio_id}/discount`, { method: "POST", cookie: boss, body: { amount: 100, reason: "goodwill" } });
    assert.equal(own.res.status, 200);
    // reversal above a refund limit needs approval for a custom role lacking `approve`
    const role = (await call("/api/roles", { method: "POST", cookie: boss, body: { name: "Cashier", base_role: "front_desk", permissions: ["folio", "folio.reverse", "stays", "setup"] } })).json.id;
    await call("/api/users/3", { method: "PATCH", cookie: boss, body: { role_id: role } });
    await call("/api/settings", { method: "PUT", cookie: boss, body: { refund_approval_limit: 5000, require_approval_rate_override: true } });
    const chargeLine = db.prepare("SELECT id FROM folio_lines WHERE folio_id = ? AND kind = 'charge' AND amount = 10000").get(res.folio_id).id;
    const rv = await call(`/api/folio-lines/${chargeLine}/reverse`, { method: "POST", cookie: clerk, body: { reason: "wrong room" } });
    assert.equal(rv.res.status, 202);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE reverses_id = ?").get(chargeLine).c, 0);
    assert.equal((await call(`/api/approvals/${rv.json.approval_id}/approve`, { method: "POST", cookie: boss })).res.status, 200);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE reverses_id = ?").get(chargeLine).c, 1);
    // rate override needs approval; the booking appears only after approval
    const before = db.prepare("SELECT COUNT(*) c FROM reservations").get().c;
    const ro = await call("/api/reservations", { method: "POST", cookie: clerk, body: { room_type_id: std, guest_name: "Rate Guest", check_in: "2030-04-01", check_out: "2030-04-02", rate_per_night: 5000 } });
    assert.equal(ro.res.status, 202); assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations").get().c, before);
    const normal = await call("/api/reservations", { method: "POST", cookie: clerk, body: { room_type_id: std, guest_name: "Std Guest", check_in: "2030-04-03", check_out: "2030-04-04" } });
    assert.equal(normal.res.status, 200, "no override, no approval");
    assert.equal((await call(`/api/approvals/${ro.json.approval_id}/approve`, { method: "POST", cookie: mgr })).res.status, 200);
    assert.equal(db.prepare("SELECT rate_per_night, guest_id FROM reservations WHERE id = (SELECT MAX(id) FROM reservations)").get().rate_per_night, 5000);
    // tax rules
    const tr = await call("/api/tax-rules", { method: "POST", cookie: clerk, body: { dept: "room", name: "City tax", rate_bp: 300 } });
    assert.equal(tr.res.status, 202); assert.equal(db.prepare("SELECT COUNT(*) c FROM tax_rules WHERE name = 'City tax'").get().c, 0);
    await call(`/api/approvals/${tr.json.approval_id}/approve`, { method: "POST", cookie: mgr });
    assert.equal(db.prepare("SELECT COUNT(*) c FROM tax_rules WHERE name = 'City tax'").get().c, 1);
    // cancel by the requester
    const tr2 = await call("/api/tax-rules", { method: "POST", cookie: clerk, body: { dept: "room", name: "Other", rate_bp: 100 } });
    assert.equal((await call(`/api/approvals/${tr2.json.approval_id}/cancel`, { method: "POST", cookie: clerk })).res.status, 200);
    assert.equal((await call(`/api/approvals/${tr2.json.approval_id}/approve`, { method: "POST", cookie: mgr })).res.status, 409);
    // a requester who is also an approver is never asked, and an approver cannot decide their own pending request
    const { requestApproval: rq, decide } = await import("../src/approvals.js");
    let id; try { rq(db, { id: 3, role: "front_desk" }, "tax_rule.delete", "x", { id: 999 }); } catch (e) { id = e.extra.approval_id; }
    assert.throws(() => decide(db, { id: 3, role: "front_desk", perms: ["approve"] }, id, true), (e) => e.code === "four_eyes");
    // payroll: the preparer cannot finalize while another approver exists
    const run = (await call("/api/payroll-runs", { method: "POST", cookie: boss, body: { period_start: "2030-03-01", period_end: "2030-03-15" } })).json;
    const rid = run.id ?? run.run_id;
    assert.equal(db.prepare("SELECT created_by FROM payroll_runs WHERE id = ?").get(rid).created_by, 1);
    assert.equal((await call(`/api/payroll-runs/${rid}/finalize`, { method: "POST", cookie: boss })).json.code, "four_eyes");
    assert.equal((await call(`/api/payroll-runs/${rid}/finalize`, { method: "POST", cookie: mgr })).res.status, 200);
    assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action IN ('approval.request','approval.approve','approval.reject','approval.cancel')").get().c >= 10);
  } finally { server.close(); }
});

test("payroll four-eyes does not lock a one-person hotel: the sole owner may finalize their own run", async () => {
  const { otherApprovers } = await import("../src/approvals.js");
  const { createOrRecalcRun, finalizeRun } = await import("../src/payroll.js");
  const { db } = hotel(1);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  assert.equal(otherApprovers(db, 1).length, 0);
  const run = createOrRecalcRun(db, { id: 1, role: "owner" }, { period_start: "2030-03-01", period_end: "2030-03-15" });
  assert.doesNotThrow(() => finalizeRun(db, { id: 1, role: "owner" }, run.id ?? run.run_id));
  createUser(db, { username: "mgr", name: "Manager", role: "manager", password: "correct-horse-2" });
  assert.equal(otherApprovers(db, 1).length, 1);
  const run2 = createOrRecalcRun(db, { id: 1, role: "owner" }, { period_start: "2030-04-01", period_end: "2030-04-15" });
  assert.throws(() => finalizeRun(db, { id: 1, role: "owner" }, run2.id ?? run2.run_id), (e) => e.code === "four_eyes");
});

test("hosted mode (#16): login failures and booking throttles are per hotel; per-hotel request budget", async () => {
  const { login, LOGIN_LIMITS } = await import("../src/auth.js");
  const dir = mkdtempSync(join(tmpdir(), "tenants2-"));
  const a = provisionTenant(dir, "alpha", { hotelName: "Alpha", ownerPassword: "correct-horse-1" });
  const b = provisionTenant(dir, "bravo", { hotelName: "Bravo", ownerPassword: "correct-horse-1" });
  for (const d of [a, b]) setSetting(d, "online_booking_enabled", "1");
  const ctr = async (fn) => { try { await fn(); return "ok"; } catch (e) { return e.code; } };
  // same address and same user name in both hotels: failures in one never throttle the other
  for (let i = 0; i < LOGIN_LIMITS.user; i++) await ctr(() => login(a, "owner", "wrong", "5.5.5.5"));
  assert.equal(await ctr(() => login(a, "owner", "correct-horse-1", "5.5.5.5")), "throttled");
  assert.equal(await ctr(() => login(b, "owner", "correct-horse-1", "5.5.5.5")), "ok");
  // booking spam from one address in hotel A does not use up hotel B's allowance
  for (let i = 0; i < 12; i++) await ctr(() => publicBook(a, { guest_name: "Spam", email: "s@example.test", accept_terms: true, check_in: "2030-01-01", check_out: "2030-01-02", room_type_id: 1 }, "6.6.6.6"));
  assert.equal(await ctr(() => publicBook(a, { guest_name: "Spam", email: "s@example.test", accept_terms: true, check_in: "2030-01-01", check_out: "2030-01-02", room_type_id: 1 }, "6.6.6.6")), "throttled");
  assert.notEqual(await ctr(() => publicBook(b, { guest_name: "Spam", email: "s@example.test", accept_terms: true, check_in: "2030-01-01", check_out: "2030-01-02", room_type_id: 1 }, "6.6.6.6")), "throttled");
  // request budget: a hotel that exhausts its tokens is refused, another is not, and tokens refill with time
  const pool = new TenantPool(dir, "stays.example.test");
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i++) assert.equal(pool.allow("alpha.stays.example.test", t0, 5), true);
  assert.equal(pool.allow("alpha.stays.example.test", t0, 5), false);
  assert.equal(pool.allow("bravo.stays.example.test", t0, 5), true);
  assert.equal(pool.allow("alpha.stays.example.test", t0 + 12_000, 5), true, "one token per 12 s at 5 per minute");
});

test("PII (#12): encrypted at rest, masked by default, reveal and print are audited, blind-index search, signatures separate, retention purge, key handling", async () => {
  const pii = await import("../src/pii.js");
  const { updateGuest, guestProfile, listGuests, guestRegister, eraseGuest } = await import("../src/guests.js");
  const { registrationCardHtml } = await import("../src/docs.js");
  const { guestRegisterCsv } = await import("../src/exports.js");
  const { db, std } = hotel(1);
  const r = book(db, std); const gid = db.prepare("SELECT guest_id FROM reservations WHERE id = ?").get(r.id).guest_id;
  const SIG = "data:image/png;base64,iVBORw0KGgo=";
  // without a key nothing is encrypted and the status says so
  delete process.env.PII_KEY;
  updateGuest(db, OWNER, gid, { passport_no: "A1234567", id_number: "9999-8888" });
  assert.equal(db.prepare("SELECT passport_no FROM guests WHERE id = ?").get(gid).passport_no, "A1234567");
  assert.deepEqual(pii.piiStatus(db), { enabled: false, fields_stored: 2, fields_unencrypted: 2 });
  process.env.PII_KEY = "a-long-operator-held-secret";
  try {
    assert.equal(pii.encryptExisting(db), 2);
    const raw = db.prepare("SELECT passport_no, id_number, passport_idx FROM guests WHERE id = ?").get(gid);
    assert.match(raw.passport_no, /^pii1:/); assert.doesNotMatch(raw.passport_no + raw.id_number, /A1234567|9999/); assert.match(raw.passport_idx, /^[0-9a-f]{64}$/);
    assert.equal(pii.encryptExisting(db), 0, "idempotent");
    assert.equal(pii.piiStatus(db).fields_unencrypted, 0);
    // new writes are encrypted; the same value encrypts differently each time; field binding (AAD) stops swaps
    updateGuest(db, OWNER, gid, { date_of_birth: "1990-04-05", visa_no: "V-555" });
    const dob = db.prepare("SELECT date_of_birth FROM guests WHERE id = ?").get(gid).date_of_birth;
    assert.match(dob, /^pii1:/); assert.notEqual(pii.encryptField(db, "date_of_birth", "1990-04-05"), dob);
    assert.equal(pii.decryptField(db, "visa_no", dob), "[encrypted: wrong PII_KEY]", "ciphertext moved to another field does not decrypt");
    // display is masked; a masked value sent back unchanged leaves the data alone
    const shown = guestProfile(db, gid).guest;
    assert.equal(shown.passport_no, "••••4567"); assert.equal(shown.date_of_birth, "••••••••••"); assert.equal(shown.signature, undefined);
    updateGuest(db, OWNER, gid, { passport_no: shown.passport_no, name: "Anita R. Rao" });
    assert.equal(pii.decryptField(db, "passport_no", db.prepare("SELECT passport_no FROM guests WHERE id = ?").get(gid).passport_no), "A1234567");
    // search by passport works through the blind index (exact), and not by fragment of ciphertext
    assert.equal(listGuests(db, { q: "A1234567" }).length, 1); assert.equal(listGuests(db, { q: "a1234567" }).length, 1); assert.equal(listGuests(db, { q: "pii1" }).length, 0);
    // signature lives in its own table, never in the guest row or the profile
    updateGuest(db, OWNER, gid, { signature: SIG });
    assert.equal(db.prepare("SELECT signature FROM guests WHERE id = ?").get(gid).signature, ""); assert.equal(pii.getSignature(db, gid), SIG);
    assert.equal(guestProfile(db, gid).guest.has_signature, true);
    // reveal needs a purpose and is audited; print and export are audited too
    assert.throws(() => pii.revealGuest(db, OWNER, gid, ""), /Say why/);
    assert.equal(pii.revealGuest(db, OWNER, gid, "police request").passport_no, "A1234567");
    const card = registrationCardHtml(db, r.id, OWNER); assert.match(card, /A1234567/); assert.match(card, /Guest signature/); assert.match(card, /data:image\/png/);
    checkIn(db, OWNER, r.id, 1);
    const csv = guestRegisterCsv(db, "2000-01-01", "2999-12-31", false, OWNER); assert.match(csv, /A1234567/); assert.match(csv, /1990-04-05/);
    const views = db.prepare("SELECT action, detail FROM audit_log WHERE action IN ('pii.view','pii.export') ORDER BY id").all();
    assert.deepEqual(views.map((v) => v.action), ["pii.view", "pii.view", "pii.export"]);
    assert.match(views[0].detail, /police request/); assert.doesNotMatch(JSON.stringify(views), /A1234567|9999-8888/, "values never go into the log");
    // wrong key reads as unreadable, not as garbage
    process.env.PII_KEY = "a-different-operator-secret!!";
    assert.equal(guestRegister(db, { from: "2000-01-01", to: "2999-12-31" })[0].passport_no, "[encrypted: wrong PII_KEY]");
    delete process.env.PII_KEY;
    assert.equal(guestRegister(db, { from: "2000-01-01", to: "2999-12-31" })[0].passport_no, "[encrypted: PII_KEY missing]");
    process.env.PII_KEY = "a-long-operator-held-secret";
    // retention purge: only guests who left before the cutoff, never in-house guests; keeps name and stays
    assert.equal(pii.purgeIdData(db, OWNER, 365).purged, 0, "in-house guest is kept");
    checkOut(db, OWNER, r.id);
    assert.equal(pii.purgeIdData(db, OWNER, 365).purged, 0, "left too recently");
    setSetting(db, "business_date", "2032-01-01");
    assert.throws(() => pii.purgeIdData(db, OWNER, 5), /at least 30/);
    assert.equal(pii.purgeIdData(db, OWNER, 365).purged, 1);
    const after = db.prepare("SELECT name, passport_no, id_number, date_of_birth, passport_idx FROM guests WHERE id = ?").get(gid);
    assert.equal(after.name, "Anita R. Rao"); assert.deepEqual([after.passport_no, after.id_number, after.date_of_birth, after.passport_idx], ["", "", "", ""]);
    assert.equal(pii.getSignature(db, gid), ""); assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE guest_id = ?").get(gid).c, 1);
    assert.equal(pii.purgeIdData(db, OWNER, 365).purged, 0);
  } finally { delete process.env.PII_KEY; }
});

test("duplicate guests (#21): detected by contact with similar name, never by name alone, dismissible; merge moves everything, keeps flags, fills blanks, audited", async () => {
  const { findDuplicates, mergeGuests, dismissDuplicate } = await import("../src/guestmerge.js");
  const { updateGuest } = await import("../src/guests.js");
  const { db, std } = hotel(8);
  const mk = (name, extra = {}) => { const r = book(db, std, D, "2030-03-06", { guest_name: name, ...extra }); return { ...r, gid: db.prepare("SELECT guest_id FROM reservations WHERE id = ?").get(r.id).guest_id }; };
  const a = mk("Anita Rao", { email: "anita@example.test", phone: "+91 98765 43210" });
  const b = mk("Anita  Rau", { email: "ANITA@example.test", phone: "" });          // same email, near name
  const c = mk("Anita Rao", { phone: "098765-43210" });                              // same phone tail, same name
  const family = mk("Ravi Rao", { email: "anita@example.test" });                   // shared email, different name: NOT a duplicate
  const sameName = mk("Priya Shah", { email: "p1@example.test" }); mk("Priya Shah", { email: "p2@example.test" }); // same name only: NOT a duplicate
  const groups = findDuplicates(db);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].guests.map((g) => g.id).sort(), [a.gid, b.gid, c.gid].sort());
  assert.ok(groups[0].reasons.includes("same email") && groups[0].reasons.includes("same phone"));
  assert.ok(!groups[0].guests.some((g) => g.id === family.gid || g.id === sameName.gid));
  // dismissing a pair removes it
  dismissDuplicate(db, OWNER, c.gid, a.gid);
  assert.deepEqual(findDuplicates(db)[0].guests.map((g) => g.id).sort(), [a.gid, b.gid].sort());
  // merge b into a: reservations and folios move, blanks fill, flags survive, signature moves, merged row is gone, history kept
  updateGuest(db, OWNER, b.gid, { blacklisted: true, nationality: "India", notes: "prefers high floor", signature: "data:image/png;base64,iVBORw0KGgo=" });
  const out = mergeGuests(db, OWNER, a.gid, b.gid);
  assert.equal(out.reservations_moved, 1); assert.equal(out.folios_moved, 1); assert.ok(out.filled.includes("nationality"));
  const kept = db.prepare("SELECT * FROM guests WHERE id = ?").get(a.gid);
  assert.equal(kept.blacklisted, 1, "do-not-book survives"); assert.equal(kept.nationality, "India"); assert.match(kept.notes, /high floor/); assert.equal(kept.email, "anita@example.test");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM guests WHERE id = ?").get(b.gid).c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE guest_id = ?").get(a.gid).c, 2);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folios WHERE guest_id = ? OR reservation_id IN (SELECT id FROM reservations WHERE guest_id = ?)").get(a.gid, a.gid).c >= 2, true);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM guest_signatures WHERE guest_id = ?").get(a.gid).c, 1);
  assert.equal(db.prepare("SELECT merged_name FROM guest_merges WHERE kept_id = ?").get(a.gid).merged_name, "Anita  Rau");
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'guest.merge'").get().detail, /merged_name/);
  // guards
  assert.throws(() => mergeGuests(db, OWNER, a.gid, a.gid), /two different/);
  assert.throws(() => mergeGuests(db, OWNER, a.gid, 9999), /not found/i);
  // a duplicate profile cannot slip past a do-not-book flag in the other direction either
  assert.equal(findDuplicates(db).length, 0);
});

test("night audit pack (#23): control totals pass on a clean day, fail loudly when the books are wrong, exceptions are listed, printable page renders", async () => {
  const { auditPack, auditPackHtml } = await import("../src/auditpack.js");
  const { closeBusinessDay } = await import("../src/nightaudit.js");
  const { postPayment } = await import("../src/billing.js");
  const { postDiscount } = await import("../src/finance.js");
  const { db, std } = hotel(2);
  const a = book(db, std, D, "2030-03-07", { guest_name: "Audit Guest" }); checkIn(db, OWNER, a.id, 1);
  const b = book(db, std, D, "2030-03-07", { guest_name: "Never Arrives" });
  postPayment(db, OWNER, { folio_id: a.folio_id, method: "cash", amount: 3000 });
  const open = auditPack(db, D);
  assert.equal(open.closed, null); assert.equal(open.all_controls_pass, true);
  assert.equal(open.payments_by_method[0].method, "cash"); assert.equal(open.ledgers.guest_ledger, -3000);
  assert.deepEqual(open.exceptions.no_shows_pending.map((r) => r.code), [db.prepare("SELECT code FROM reservations WHERE id = ?").get(b.id).code]);
  // close the day, then give a discount: the pack ties out and lists both as exceptions
  const closed = closeBusinessDay(db, OWNER); assert.equal(closed.rooms_posted, 1);
  postDiscount(db, OWNER, { folio_id: a.folio_id, amount: 500, reason: "service recovery" });
  const pack = auditPack(db, D);
  assert.equal(pack.closed.rooms_posted, 1); assert.equal(pack.all_controls_pass, true, JSON.stringify(pack.controls.filter((c) => !c.ok)));
  assert.equal(pack.exceptions.discounts.length, 1);
  assert.equal(pack.revenue_by_dept.find((r) => r.dept === "room").net, 10000);
  assert.ok(pack.controls.length >= 5);
  const html = auditPackHtml(db, D);
  assert.match(html, /Night audit pack/); assert.match(html, /PASS/); assert.doesNotMatch(html, /FAIL/); assert.match(html, /Audit Guest|service recovery/);
  // wrong books are caught: a closed folio that still owes money, and an overbooked night
  db.exec(`UPDATE folios SET status = 'closed', invoice_no = 'INV-X' WHERE id = ${a.folio_id}`);
  const bad = auditPack(db, D);
  assert.equal(bad.all_controls_pass, false); assert.match(bad.controls.find((c) => !c.ok).name, /closed folio/);
  assert.match(auditPackHtml(db, D), /FAIL/);
  db.exec(`UPDATE folios SET status = 'open', invoice_no = NULL WHERE id = ${a.folio_id}`);
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO reservations (code, guest_id, room_type_id, check_in, check_out, rate_per_night, status, created_at) VALUES (?, 1, ?, ?, ?, 100, 'reserved', ?)").run("X" + i, std, "2030-03-10", "2030-03-11", new Date().toISOString());
  assert.match(auditPack(db, D).controls.find((c) => !c.ok).name, /overbooked/);
  assert.throws(() => auditPack(db, "nonsense"), /YYYY-MM-DD/);
});

test("booking policies (#20): free period on the hotel's clock, fees by kind, waiver is logged, no-show, deposit auto-cancel, policy text, validation", async () => {
  const { feeNow, policyText, cleanPolicy, enforceDeposits, policyFor } = await import("../src/policy.js");
  const { cancelReservation, markNoShow, getReservation } = await import("../src/stays.js");
  const { postPayment } = await import("../src/billing.js");
  const { addRatePlan } = await import("../src/pricing.js");
  const { db, std } = hotel(6);
  setSetting(db, "timezone", "Asia/Kolkata"); setSetting(db, "checkin_time", "14:00");
  assert.throws(() => cleanPolicy({ cancel_fee_kind: "weird" }), /cancel_fee_kind/);
  assert.throws(() => cleanPolicy({ cancel_fee_kind: "percent", cancel_fee_value: 20000 }), /cancel_fee_value/);
  const flex = addRatePlan(db, OWNER, { code: "FLEX", name: "Flexible", cancel_free_hours: 48, cancel_fee_kind: "first_night", noshow_fee_kind: "percent", noshow_fee_value: 5000 });
  const nr = addRatePlan(db, OWNER, { code: "NR", name: "Non-refundable", cancel_free_hours: 3, cancel_fee_kind: "percent", cancel_fee_value: 10000, deposit_bp: 3000, deposit_due_hours: 24 });
  const a = book(db, std, "2030-03-10", "2030-03-12", { rate_plan_id: flex }); // 2 nights x 10000
  const row = () => db.prepare("SELECT * FROM reservations WHERE id = ?").get(a.id);
  // arrival 10 Mar 14:00 local, free until 8 Mar 14:00 local = 8 Mar 08:30 UTC
  const before = feeNow(db, row(), new Date("2030-03-08T08:29:00Z")), after = feeNow(db, row(), new Date("2030-03-08T08:31:00Z"));
  assert.equal(before.cancel_fee, 0); assert.equal(before.in_free_period, true); assert.equal(before.free_until, "2030-03-08 14:00");
  assert.equal(after.cancel_fee, 10000); assert.equal(after.in_free_period, false); assert.equal(after.noshow_fee, 10000, "50% of 20000");
  assert.match(policyText(before.policy, (n) => `$${n / 100}`), /Free cancellation until 2 days before arrival; after that the first night is charged\. No-show: 50% of the stay is charged\./);
  assert.match(getReservation(db, a.id).policy.text, /Free cancellation/);
  // default hotel policy applies to the standard rate, and plan-less default is "always free"
  const plain = book(db, std, "2030-03-10", "2030-03-11");
  assert.equal(feeNow(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(plain.id), new Date("2030-03-10T12:00:00Z")).cancel_fee, 0);
  setSetting(db, "default_policy", JSON.stringify({ cancel_free_hours: 24, cancel_fee_kind: "fixed", cancel_fee_value: 2500 }));
  assert.equal(policyFor(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(plain.id)).source, "booking terms");
  assert.equal(feeNow(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(plain.id), new Date("2030-03-10T12:00:00Z")).cancel_fee, 0, "booked before the change: still always free");
  const plain2 = book(db, std, "2030-03-10", "2030-03-11", { guest_name: "After the change" });
  assert.equal(feeNow(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(plain2.id), new Date("2030-03-10T12:00:00Z")).cancel_fee, 2500);
  db.prepare("UPDATE reservations SET policy_json = NULL WHERE id = ?").run(plain.id); // a booking from before terms were stored follows the live default
  assert.equal(policyFor(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(plain.id)).source, "hotel default");
  // cancelling with no fee given applies the policy automatically (real clock is long before 2030, so inside the free period => 0)
  const c = cancelReservation(db, OWNER, a.id, { reason: "guest asked" });
  assert.equal(c.folio_balance, 0);
  // force a late cancellation by moving the booking close to "now": the fee is posted automatically; an explicit 0 is a logged waiver
  const today = new Date().toISOString().slice(0, 10);
  setSetting(db, "business_date", today);
  const late = book(db, std, today, addDaysT(today, 2), { rate_plan_id: flex });
  const late2 = book(db, std, today, addDaysT(today, 2), { rate_plan_id: flex });
  const lc = cancelReservation(db, OWNER, late.id, {}); assert.equal(lc.folio_balance, 10000, "first night charged by policy");
  const lw = cancelReservation(db, OWNER, late2.id, { fee: 0, reason: "manager waived" }); assert.equal(lw.folio_balance, 0);
  const logs = db.prepare("SELECT detail FROM audit_log WHERE action = 'reservation.cancel' ORDER BY id").all().map((r) => JSON.parse(r.detail));
  assert.deepEqual([logs[1].fee, logs[1].overridden, logs[2].fee, logs[2].policy_fee, logs[2].overridden], [10000, false, 0, 10000, true]);
  // no-show applies the no-show policy
  const ns = book(db, std, today, addDaysT(today, 2), { rate_plan_id: flex });
  assert.equal(markNoShow(db, OWNER, ns.id, {}).folio_balance, 10000);
  // deposits: unpaid booking is cancelled after the window; a paid one is kept; nothing is charged
  const d1 = book(db, std, "2030-05-01", "2030-05-03", { rate_plan_id: nr }), d2 = book(db, std, "2030-05-01", "2030-05-03", { rate_plan_id: nr });
  assert.equal(feeNow(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(d1.id)).deposit_required, 6000, "30% of 20000");
  postPayment(db, OWNER, { folio_id: d2.folio_id, method: "card", amount: 6000 });
  assert.equal(enforceDeposits(db, cancelReservation, new Date(Date.now() + 23 * 3600_000)), 0, "inside the window");
  assert.equal(enforceDeposits(db, cancelReservation, new Date(Date.now() + 25 * 3600_000)), 1);
  assert.equal(db.prepare("SELECT status FROM reservations WHERE id = ?").get(d1.id).status, "cancelled");
  assert.equal(db.prepare("SELECT status FROM reservations WHERE id = ?").get(d2.id).status, "reserved");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE folio_id = ? AND dept = 'cancellation'").get(d1.folio_id).c, 0);
  assert.equal(enforceDeposits(db, cancelReservation, new Date(Date.now() + 26 * 3600_000)), 0, "idempotent");
  function addDaysT(d, n) { return new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10); }
});

test("reservation list (#70): server paging, filters, original shape kept without paging params", async () => {
  const { db, std } = hotel(12);
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  for (let i = 0; i < 10; i++) book(db, std, `2030-03-${String(5 + i).padStart(2, "0")}`, `2030-03-${String(6 + i).padStart(2, "0")}`, { guest_name: `Guest ${i}`, source: i % 2 ? "booking.com" : "direct" });
  const server = createServer(createApp(db)).listen(0), base = `http://127.0.0.1:${server.address().port}`;
  try {
    const lg = await fetch(base + "/api/login", { method: "POST", headers: { "x-hotel-csrf": "1", "content-type": "application/json" }, body: JSON.stringify({ username: "boss", password: "correct-horse-1" }) });
    const cookie = lg.headers.get("set-cookie").split(";")[0];
    const get = async (q) => (await fetch(base + "/api/reservations" + q, { headers: { cookie } })).json();
    assert.ok(Array.isArray(await get("")), "no paging params: plain list as before");
    const p1 = await get("?per=4&page=1"), p3 = await get("?per=4&page=3");
    assert.deepEqual([p1.total, p1.pages, p1.items.length, p3.items.length], [10, 3, 4, 2]);
    const ids = new Set([...(await get("?per=4&page=1")).items, ...(await get("?per=4&page=2")).items, ...p3.items].map((r) => r.id)); assert.equal(ids.size, 10, "pages do not overlap or skip");
    assert.equal((await get("?per=50&source=booking.com")).total, 5);
    assert.equal((await get("?per=50&arrive_from=2030-03-10&arrive_to=2030-03-12")).total, 3);
    assert.equal((await get("?per=50&q=Guest%207")).total, 1);
    assert.equal((await get("?per=50&unconfirmed=1")).total, 0);
    assert.equal((await get("?per=1000&page=99")).items.length, 0, "per is capped, page past the end is empty");
    assert.equal((await fetch(base + "/api/reservations?per=0", { headers: { cookie } })).status, 400);
    assert.equal((await fetch(base + "/api/reservations?arrive_from=nope&per=5", { headers: { cookie } })).status, 400);
  } finally { server.close(); }
});

test("promo codes (#26): percent and fixed, stay window, min nights, room type, usage cap counts live bookings only, public page shows the discount", async () => {
  const { addPromo, promoUses } = await import("../src/pricing.js");
  const { cancelReservation } = await import("../src/stays.js");
  const { db, std } = hotel(4);
  setSetting(db, "online_booking_enabled", "1"); setSetting(db, "online_hold_minutes", "0");
  assert.throws(() => addPromo(db, OWNER, { code: "x", kind: "percent", value: 10 }), /code:/);
  assert.throws(() => addPromo(db, OWNER, { code: "BAD", kind: "percent", value: 20000 }), /value/);
  assert.throws(() => addPromo(db, OWNER, { code: "BAD", kind: "other", value: 1 }), /kind/);
  addPromo(db, OWNER, { code: "SPRING10", kind: "percent", value: 1000, stay_from: "2030-03-01", stay_to: "2030-03-31" });
  addPromo(db, OWNER, { code: "FLAT15", kind: "fixed_per_night", value: 1500, min_los: 2, max_uses: 2 });
  assert.throws(() => addPromo(db, OWNER, { code: "spring10", kind: "percent", value: 500 }), /already exists/);
  const rate = (r) => db.prepare("SELECT rate_per_night, promo_code FROM reservations WHERE id = ?").get(r.id);
  const a = book(db, std, "2030-03-10", "2030-03-12", { promo_code: "spring10" }); // case-insensitive; 10% off 10000
  assert.deepEqual([rate(a).rate_per_night, rate(a).promo_code], [9000, "SPRING10"]);
  assert.equal(db.prepare("SELECT SUM(rate) s FROM reservation_nights WHERE reservation_id = ?").get(a.id).s, 18000);
  assert.throws(() => book(db, std, "2030-04-10", "2030-04-12", { promo_code: "SPRING10" }), /stays 2030-03-01 to 2030-03-31/);
  assert.throws(() => book(db, std, "2030-03-30", "2030-04-02", { promo_code: "SPRING10" }), /stays/, "stay must end inside the window");
  assert.throws(() => book(db, std, "2030-03-10", "2030-03-11", { promo_code: "FLAT15" }), /at least 2 nights/);
  assert.throws(() => book(db, std, "2030-03-10", "2030-03-12", { promo_code: "NOPE" }), /not valid/);
  assert.throws(() => book(db, std, "2030-03-10", "2030-03-12", { promo_code: "SPRING10", rate_per_night: 5000 }), /cannot be combined/);
  // usage cap: two uses; a cancelled booking gives its use back
  const f1 = book(db, std, "2030-05-01", "2030-05-03", { promo_code: "FLAT15" }), f2 = book(db, std, "2030-05-01", "2030-05-03", { promo_code: "FLAT15" });
  assert.equal(rate(f1).rate_per_night, 8500); assert.equal(promoUses(db, "FLAT15"), 2);
  assert.throws(() => book(db, std, "2030-05-01", "2030-05-03", { promo_code: "FLAT15" }), /used up/);
  cancelReservation(db, OWNER, f2.id, {}); assert.equal(promoUses(db, "FLAT15"), 1);
  assert.doesNotThrow(() => book(db, std, "2030-05-01", "2030-05-03", { promo_code: "FLAT15" }));
  // deactivate
  db.prepare("UPDATE promo_codes SET active = 0 WHERE code = 'SPRING10'").run();
  assert.throws(() => book(db, std, "2030-03-20", "2030-03-22", { promo_code: "SPRING10" }), /not valid/);
  db.prepare("UPDATE promo_codes SET active = 1 WHERE code = 'SPRING10'").run();
  // public page: discounted total with the list price shown, a bad code says why, and the booking keeps the code
  const av = publicAvailability(db, { from: "2030-03-20", to: "2030-03-22", promo_code: "spring10" });
  assert.deepEqual([av.options[0].total, av.options[0].list_total, av.options[0].promo], [18000, 20000, "SPRING10"]);
  const bad = publicAvailability(db, { from: "2030-06-20", to: "2030-06-22", promo_code: "SPRING10" });
  assert.equal(bad.options[0].total, 20000); assert.match(bad.promo_error, /stays/);
  const pb = await publicBook(db, { room_type_id: std, guest_name: "Promo Guest", email: "promo@example.test", check_in: "2030-03-20", check_out: "2030-03-22", accept_terms: true, promo_code: "SPRING10" }, "3.3.3.3");
  assert.equal(db.prepare("SELECT promo_code, rate_per_night FROM reservations WHERE code = ?").get(pb.code).rate_per_night, 9000);
});

test("PII key rotation (#12): re-encrypts every field under a new key and salt, keeps search working, refuses a wrong old key and changes nothing on failure", async () => {
  const pii = await import("../src/pii.js");
  const { updateGuest, listGuests } = await import("../src/guests.js");
  const { db, std } = hotel(1);
  const r = book(db, std); const gid = db.prepare("SELECT guest_id FROM reservations WHERE id = ?").get(r.id).guest_id;
  const OLD = "a-long-operator-held-secret", NEW = "a-brand-new-operator-secret";
  process.env.PII_KEY = OLD;
  try {
    updateGuest(db, OWNER, gid, { passport_no: "A1234567", id_number: "9999-8888", date_of_birth: "1990-04-05" });
    const before = db.prepare("SELECT passport_no, id_number, passport_idx FROM guests WHERE id = ?").get(gid);
    const saltBefore = getSetting(db, "pii_salt");
    assert.throws(() => pii.rotatePiiKey(db, OWNER, "not-the-old-key-at-all", NEW), /old key/i);
    assert.throws(() => pii.rotatePiiKey(db, OWNER, OLD, "short"), /16/);
    assert.deepEqual(db.prepare("SELECT passport_no, id_number, passport_idx FROM guests WHERE id = ?").get(gid), before, "failed rotation changes nothing");
    const out = pii.rotatePiiKey(db, OWNER, OLD, NEW);
    assert.equal(out.fields, 3);
    const after = db.prepare("SELECT passport_no, id_number, passport_idx FROM guests WHERE id = ?").get(gid);
    assert.notEqual(after.passport_no, before.passport_no); assert.notEqual(after.passport_idx, before.passport_idx); assert.notEqual(getSetting(db, "pii_salt"), saltBefore);
    process.env.PII_KEY = OLD;
    assert.equal(pii.decryptField(db, "passport_no", after.passport_no), "[encrypted: wrong PII_KEY]", "old key no longer opens it");
    process.env.PII_KEY = NEW;
    assert.equal(pii.revealGuest(db, OWNER, gid, "check after rotation").passport_no, "A1234567");
    assert.equal(pii.revealGuest(db, OWNER, gid, "check after rotation").date_of_birth, "1990-04-05");
    assert.equal(listGuests(db, { q: "A1234567" }).length, 1, "blind index rebuilt under the new key");
    const log = db.prepare("SELECT detail FROM audit_log WHERE action = 'pii.rotate'").all();
    assert.equal(log.length, 1); assert.doesNotMatch(JSON.stringify(log), /A1234567|a-brand-new|a-long-operator/);
  } finally { delete process.env.PII_KEY; }
});

test("hotel-wide sign-in flood (#6): one audit entry and one email when the hotel limit is reached, none for later failures", async () => {
  const { login, LOGIN_LIMITS } = await import("../src/auth.js");
  const { db } = hotel(1);
  setSetting(db, "hotel_email", "front@example.com");
  const ins = db.prepare("INSERT INTO login_failures (ts, username, ip) VALUES (?, ?, ?)");
  for (let i = 0; i < LOGIN_LIMITS.global - 1; i++) ins.run(Date.now(), "u" + i, "10.0." + (i % 250) + "." + Math.floor(i / 250));
  await assert.rejects(() => login(db, "fresh-name", "x", "8.8.8.8"), { code: "unauthorized" });
  await assert.rejects(() => login(db, "fresh-name", "x", "8.8.8.8"), { code: "throttled" });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'auth.flood'").get().c, 1);
  const m = db.prepare("SELECT to_addr FROM messages WHERE template = 'security_alert'").all();
  assert.deepEqual(m.map((x) => x.to_addr), ["front@example.com"], "falls back to the hotel email");
});

test("hosted provisioning API and plan limits (#16): token-gated, creates a hotel, sets quotas that rooms, users and storage obey, tenants cannot lift them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tenants-"));
  const pool = new TenantPool(dir, "stays.example.test");
  const TOKEN = "operator-token-0123456789abcdef";
  process.env.PROVISION_TOKEN = TOKEN;
  const server = createServer(createApp(pool)).listen(0);
  const port = server.address().port;
  const call = (host, path, { method = "GET", body, token, cookie } = {}) => new Promise((ok, fail) => {
    const payload = body === undefined ? null : JSON.stringify(body); // fetch() cannot set Host, so use http.request
    const rq = httpRequest({ port, host: "127.0.0.1", path, method, headers: { host, "content-type": "application/json", "x-hotel-csrf": "1", ...(token && { authorization: `Bearer ${token}` }), ...(cookie && { cookie }) } }, (res) => {
      let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let json = {}; try { json = JSON.parse(t); } catch { /* not json */ } ok({ status: res.statusCode, json, cookie: String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0] }); });
    });
    rq.on("error", fail); rq.end(payload);
  });
  const ADMIN = "stays.example.test", mk = (extra = {}) => ({ slug: "dunes", hotel_name: "Dunes", owner_password: "correct-horse-1", ...extra });
  try {
    // token required; wrong token refused; reachable only on the base domain, never on a hotel's own address
    assert.equal((await call(ADMIN, "/api/admin/tenants", { method: "POST", body: mk() })).status, 401);
    assert.equal((await call(ADMIN, "/api/admin/tenants", { method: "POST", body: mk(), token: "x".repeat(31) })).status, 401);
    assert.equal(existsSync(join(dir, "dunes.db")), false);
    const made = await call(ADMIN, "/api/admin/tenants", { method: "POST", body: mk({ quotas: { rooms: 2, users: 2, storage_mb: 50 } }), token: TOKEN });
    assert.equal(made.status, 200); assert.equal(made.json.slug, "dunes");
    assert.equal((await call(ADMIN, "/api/admin/tenants", { method: "POST", body: mk(), token: TOKEN })).status, 409);
    assert.equal((await call("dunes.stays.example.test", "/api/admin/tenants", { token: TOKEN })).status, 404);
    const list = await call(ADMIN, "/api/admin/tenants", { token: TOKEN });
    assert.deepEqual(list.json.tenants.map((t) => [t.slug, t.hotel_name, t.quotas.rooms, t.users]), [["dunes", "Dunes", 2, 1]]);
    // the hotel works under its limits and is stopped at them, for any code path
    const host = "dunes.stays.example.test";
    const login = await call(host, "/api/login", { method: "POST", body: { username: "owner", password: "correct-horse-1" } });
    assert.equal(login.status, 200);
    const db = pool.get(host);
    const std = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Std', 100)").run().lastInsertRowid);
    db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('1', ?)").run(std); db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('2', ?)").run(std);
    assert.throws(() => db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('3', ?)").run(std), /Plan limit reached: this hotel may have at most 2 rooms/);
    createUser(db, { username: "clerk", name: "Clerk", role: "front_desk", password: "correct-horse-2" });
    assert.throws(() => createUser(db, { username: "clerk2", name: "Clerk 2", role: "front_desk", password: "correct-horse-3" }), /Plan limit/);
    // the owner of the hotel cannot raise the limit through settings
    await call(host, "/api/settings", { method: "PUT", body: { quota_rooms: "999", quota_users: "999" }, cookie: login.cookie });
    assert.equal(getSetting(db, "quota_rooms"), "2");
    // storage: over the limit, writes are refused with 413 but reads and sign-out still work
    assert.equal((await call(ADMIN, "/api/admin/tenants/dunes/quota", { method: "PUT", body: { storage_mb: 0.001 }, token: TOKEN })).status, 200);
    db.exec("CREATE TABLE IF NOT EXISTS pad (x TEXT)"); db.prepare("INSERT INTO pad VALUES (?)").run("z".repeat(20000));
    const blocked = await call(host, "/api/settings", { method: "PUT", body: { hotel_name: "Dunes 2" }, cookie: login.cookie });
    assert.equal(blocked.status, 413); assert.equal(blocked.json.code, "storage_quota");
    assert.equal((await call(host, "/api/me", { cookie: login.cookie })).status, 200);
    assert.equal((await call(host, "/api/logout", { method: "POST", cookie: login.cookie })).status, 200);
    // clearing a limit lifts it; bad values are refused; the change is audited
    assert.equal((await call(ADMIN, "/api/admin/tenants/dunes/quota", { method: "PUT", body: { rooms: null, storage_mb: null }, token: TOKEN })).status, 200);
    db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('3', ?)").run(std);
    assert.equal((await call(ADMIN, "/api/admin/tenants/dunes/quota", { method: "PUT", body: { rooms: -3 }, token: TOKEN })).status, 400);
    assert.equal((await call(ADMIN, "/api/admin/tenants/nope/quota", { method: "PUT", body: { rooms: 3 }, token: TOKEN })).status, 404);
    assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'tenant.quota'").get().c >= 2);
    // without PROVISION_TOKEN the API does not exist
    delete process.env.PROVISION_TOKEN;
    assert.equal((await call(ADMIN, "/api/admin/tenants", { token: TOKEN })).status, 404);
  } finally { delete process.env.PROVISION_TOKEN; server.close(); pool.closeAll(); }
});

test("check-in wizard (#71): prep shows what is missing, one call records ID + deposit + room atomically, ID can be required, failures roll everything back", async () => {
  const { checkInPrep, checkInFull } = await import("../src/frontdesk.js");
  const pii = await import("../src/pii.js");
  const { db, std } = hotel(3);
  const room = (n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(String(n)).id;
  db.prepare("UPDATE room_types SET base_rate = 10000 WHERE id = ?").run(std);
  const plan = Number(db.prepare("INSERT INTO rate_plans (code, name, adjust_type, adjust_value, deposit_bp, deposit_due_hours) VALUES ('DEP', 'Deposit', 'percent_bp', 0, 5000, 24)").run().lastInsertRowid);
  const r = book(db, std, D, "2030-03-06", { rate_plan_id: plan, guest_name: "Wiz Guest" }); r.guest_id = getReservation(db, r.id).guest_id;
  db.prepare("UPDATE rooms SET hk_status = 'dirty' WHERE number = '101'").run();
  // prep: dirty rooms are listed but not ready, the first ready room is suggested, deposit due is half the stay, ID missing
  const prep = checkInPrep(db, OWNER, r.id);
  assert.deepEqual(prep.rooms.map((x) => [x.number, x.ready]), [["101", false], ["102", true], ["103", true]]);
  assert.equal(prep.suggested_room_id, room(102));
  assert.equal(prep.deposit.required, 10000); assert.equal(prep.deposit.paid, 0); assert.equal(prep.deposit.due, 10000);
  assert.equal(prep.id.present, false); assert.deepEqual(prep.id.fields.map((f) => f.name).slice(0, 2), ["id_type", "id_number"]);
  // ID can be required: refused without it, nothing changes
  setSetting(db, "require_id_at_checkin", "1");
  assert.equal(code(() => checkInFull(db, OWNER, r.id, { room_id: room(102) })), "id_required");
  assert.equal(getReservation(db, r.id).status, "reserved");
  // a failure after the deposit (dirty room) rolls the deposit and the ID back
  assert.equal(code(() => checkInFull(db, OWNER, r.id, { room_id: room(101), guest: { id_type: "passport", id_number: "P-1" }, deposit: { method: "cash", amount: 10000 } })), "room_not_ready");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE kind = 'payment'").get().c, 0);
  assert.equal(db.prepare("SELECT id_number FROM guests WHERE id = ?").get(r.guest_id).id_number, "");
  // the good path: ID, deposit and room in one call
  const out = checkInFull(db, OWNER, r.id, { room_id: room(102), guest: { id_type: "passport", id_number: "P-1", nationality: "India" }, deposit: { method: "card", amount: 10000 } });
  assert.equal(out.status, "checked_in"); assert.equal(out.room_number, "102"); assert.equal(out.registration_url, `/api/documents/registration/${r.id}`);
  assert.equal(db.prepare("SELECT id_number, nationality FROM guests WHERE id = ?").get(r.guest_id).id_number, "P-1");
  assert.equal(db.prepare("SELECT COALESCE(SUM(amount),0) s FROM folio_lines WHERE kind = 'payment'").get().s, 10000);
  const logged = db.prepare("SELECT detail FROM audit_log WHERE action LIKE 'reservation.check_in%'").all().map((x) => x.detail).join();
  assert.match(logged, /deposit/); assert.doesNotMatch(logged, /P-1/, "no ID value in the log");
  // without the requirement, a plain call still works as before and a masked value sent back is not stored
  setSetting(db, "require_id_at_checkin", "0");
  const r2 = book(db, std, D, "2030-03-05", { guest_name: "Plain Guest" });
  assert.equal(checkInFull(db, OWNER, r2.id, { room_id: room(103) }).status, "checked_in");
  assert.equal(code(() => checkInFull(db, OWNER, r2.id, { room_id: room(103) })), "conflict", "already in house");
  void pii;
});

test("check-out checklist (#71): prep lists blockers and warnings; one call takes the payment and checks out; early and late departures are flagged", async () => {
  const { checkOutPrep, checkOutFull } = await import("../src/frontdesk.js");
  const { db, std } = hotel(2);
  const rid = (n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(String(n)).id;
  const r = book(db, std, D, "2030-03-06", { guest_name: "Leaver" });
  checkIn(db, OWNER, r.id, rid(101));
  postCharge(db, OWNER, { folio_id: r.folio_id, dept: "room", description: "Night", unit_amount: 10000 });
  let p = checkOutPrep(db, r.id);
  assert.equal(p.balance, 10000); assert.equal(p.can_check_out, false);
  assert.deepEqual(p.checklist.filter((c) => c.blocking).map((c) => c.key), ["balance_due"]);
  assert.ok(p.checklist.some((c) => c.key === "early_departure" && /2 night/.test(c.text)), "leaving two nights early is flagged");
  assert.equal(p.folios[0].id, r.folio_id);
  // paying and checking out in one step; the invoice link is returned; room goes dirty
  assert.equal(code(() => checkOutFull(db, OWNER, r.id, { payment: { method: "" } })), "bad_request");
  const done = checkOutFull(db, OWNER, r.id, { payment: { method: "cash" } });
  assert.equal(done.status, "checked_out"); assert.equal(db.prepare("SELECT hk_status FROM rooms WHERE id = ?").get(rid(101)).hk_status, "dirty");
  assert.equal(db.prepare("SELECT COALESCE(SUM(amount),0) s FROM folio_lines WHERE kind = 'payment'").get().s, 10000);
  assert.equal(done.folios[0].balance, 0);
  // a refund due blocks with a clear reason; an overstay is a warning
  const r2 = book(db, std, D, "2030-03-05", { guest_name: "Overpaid" });
  checkIn(db, OWNER, r2.id, rid(102)); postPayment(db, OWNER, { folio_id: r2.folio_id, method: "cash", amount: 5000 });
  p = checkOutPrep(db, r2.id); assert.deepEqual(p.checklist.filter((c) => c.blocking).map((c) => c.key), ["refund_due"]);
  assert.equal(code(() => checkOutFull(db, OWNER, r2.id, {})), "balance_due");
  setSetting(db, "business_date", "2030-03-07");
  assert.ok(checkOutPrep(db, r2.id).checklist.some((c) => c.key === "late_departure"));
});

test("room features and preferences (#17): tags are normalised and bounded; connecting rooms are symmetric; bookings carry preferences", async () => {
  const { cleanTags, setRoomFeatures, connectRooms, disconnectRooms, roomConnections } = await import("../src/roomplan.js");
  const { db, std } = hotel(3);
  const id = (n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(String(n)).id;
  assert.equal(cleanTags(" Sea View, KING ,sea view,,quiet"), "sea_view,king,quiet");
  assert.equal(cleanTags(["Accessible", "high floor"]), "accessible,high_floor");
  assert.equal(code(() => cleanTags("bad;tag")), "bad_request"); assert.equal(code(() => cleanTags(Array.from({ length: 13 }, (_, i) => "t" + i).join(","))), "bad_request");
  setRoomFeatures(db, OWNER, id(101), "sea view, king");
  assert.equal(db.prepare("SELECT features FROM rooms WHERE id = ?").get(id(101)).features, "sea_view,king");
  assert.equal(code(() => setRoomFeatures(db, OWNER, 9999, "x")), "not_found");
  connectRooms(db, OWNER, id(102), id(101)); connectRooms(db, OWNER, id(101), id(102)); // idempotent, either order
  assert.deepEqual(roomConnections(db).map((c) => [c.a, c.b]), [["101", "102"]]);
  assert.equal(code(() => connectRooms(db, OWNER, id(101), id(101))), "bad_request");
  const other = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Suite', 20000)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('301', ?)").run(other);
  connectRooms(db, OWNER, id(103), id(301)); // different types may connect (a suite and a standard)
  disconnectRooms(db, OWNER, id(101), id(102));
  assert.deepEqual(roomConnections(db).map((c) => [c.a, c.b]), [["103", "301"]]);
  const r = book(db, std, D, "2030-03-05", { prefs: "Sea View, quiet" });
  assert.equal(db.prepare("SELECT prefs FROM reservations WHERE id = ?").get(r.id).prefs, "sea_view,quiet");
  assert.equal(code(() => book(db, std, D, "2030-03-05", { prefs: "a;b" })), "bad_request");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action LIKE 'room.%'").get().c >= 4, true);
});

test("auto-assign (#17): preferences first, then fewest unused features, VIP first, never a clash, dry run writes nothing, reasons for misses, scheduled once a day", async () => {
  const { setRoomFeatures, autoAssign, autoAssignTick } = await import("../src/roomplan.js");
  const { db, std } = hotel(4);
  const id = (n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(String(n)).id;
  setRoomFeatures(db, OWNER, id(101), "sea_view"); setRoomFeatures(db, OWNER, id(102), "sea_view,king"); setRoomFeatures(db, OWNER, id(103), "accessible"); setRoomFeatures(db, OWNER, id(104), "");
  const A = book(db, std, D, "2030-03-05", { guest_name: "Needs access", prefs: "accessible" });
  const B = book(db, std, D, "2030-03-05", { guest_name: "Wants view", prefs: "sea_view" });
  const C = book(db, std, D, "2030-03-05", { guest_name: "Anything" });
  const room = (r) => db.prepare("SELECT rm.number FROM reservations r LEFT JOIN rooms rm ON rm.id = r.room_id WHERE r.id = ?").get(r.id).number;
  const dry = autoAssign(db, OWNER, { dryRun: true });
  assert.deepEqual(dry.assigned.map((x) => [x.guest, x.room]).sort(), [["Anything", "104"], ["Needs access", "103"], ["Wants view", "101"]]);
  assert.equal(room(A), null, "dry run writes nothing");
  const done = autoAssign(db, OWNER, {});
  assert.deepEqual([room(A), room(B), room(C)], ["103", "101", "104"]);
  assert.equal(done.assigned.length, 3); assert.equal(autoAssign(db, OWNER, {}).assigned.length, 0, "already assigned bookings are left alone");
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'room.auto_assign'").get());
  // a preference that no free room meets still gets a room and is reported; a stay that fits nowhere is reported with a reason
  const D2 = book(db, std, "2030-03-06", "2030-03-08", { guest_name: "Wants king", prefs: "king" });
  db.prepare("UPDATE reservations SET room_id = ? WHERE id = ?").run(id(102), B.id); // B now sits in 102 from the 4th to the 6th, so 102 is taken for D2's nights? no: B leaves on the 5th
  const r2 = autoAssign(db, OWNER, { from: "2030-03-06", to: "2030-03-06" });
  assert.equal(r2.assigned[0].room, "102"); assert.deepEqual(r2.assigned[0].missed, []);
  // dirty rooms are the last choice for guests arriving today
  const { db: d2, std: s2 } = hotel(2);
  d2.prepare("UPDATE rooms SET hk_status = 'dirty' WHERE number = '101'").run();
  const only = book(d2, s2, D, "2030-03-05", { guest_name: "Today" });
  assert.equal(autoAssign(d2, OWNER, {}).assigned[0].room, "102"); void only;
  // nothing free: reported, not thrown
  const { db: d3, std: s3 } = hotel(1);
  const x = book(d3, s3, D, "2030-03-05"); d3.prepare("UPDATE reservations SET room_id = (SELECT id FROM rooms LIMIT 1) WHERE id = ?").run(x.id);
  const y = book(d3, s3, "2030-03-06", "2030-03-07", { guest_name: "Late" }); d3.prepare("UPDATE rooms SET ooo_from = '2030-03-06', ooo_to = '2030-03-08' WHERE number = '101'").run();
  const res = autoAssign(d3, OWNER, { from: "2030-03-06", to: "2030-03-06" });
  assert.equal(res.assigned.length, 0); assert.equal(res.unassigned.length, 1); assert.match(res.unassigned[0].reason, /no free room/i); void y;
  // schedule: not before the time, once per day after it, off unless enabled
  setSetting(db, "business_date", "2030-03-04"); setSetting(db, "timezone", "UTC");
  const E = book(db, std, D, "2030-03-05", { guest_name: "Scheduled" });
  assert.equal(autoAssignTick(db, new Date("2030-03-04T06:30:00Z")).ran, false, "disabled");
  setSetting(db, "auto_assign_enabled", "1");
  assert.equal(autoAssignTick(db, new Date("2030-03-04T05:30:00Z")).ran, false, "before 06:00");
  assert.equal(autoAssignTick(db, new Date("2030-03-04T06:30:00Z")).ran, true);
  assert.notEqual(room(E), null);
  assert.equal(autoAssignTick(db, new Date("2030-03-04T07:30:00Z")).ran, false, "once per day");
});

test("stay changes keep rooms honest (#17): extending an in-house guest releases a pre-assigned arrival; out-of-order blocks it; moved dates release a held room that no longer fits", async () => {
  const { db, std } = hotel(2);
  const rid = (n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(String(n)).id;
  const { modifyReservation } = await import("../src/stays.js");
  const { assignRoom } = await import("../src/dashboard.js");
  const a = book(db, std, D, "2030-03-06", { guest_name: "In house" }); checkIn(db, OWNER, a.id, rid(101));
  const next = book(db, std, "2030-03-06", "2030-03-08", { guest_name: "Next arrival" }); assignRoom(db, OWNER, next.id, rid(101));
  const out = modifyReservation(db, OWNER, a.id, { check_out: "2030-03-08" });
  assert.deepEqual(out.released.map((x) => x.code), [getReservation(db, next.id).code]);
  assert.equal(getReservation(db, next.id).room_id, null);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'reservation.room_released'").get());
  // out of order across the extension is refused, nothing changes
  db.prepare("UPDATE rooms SET ooo_from = '2030-03-09', ooo_to = '2030-03-12' WHERE number = '101'").run();
  assert.equal(code(() => modifyReservation(db, OWNER, a.id, { check_out: "2030-03-10" })), "room_not_ready");
  assert.equal(getReservation(db, a.id).check_out, "2030-03-08");
  // an unarrived booking whose dates move onto another stay of its held room loses the hold, keeps the booking
  const p = book(db, std, "2030-03-10", "2030-03-11", { guest_name: "Moves" }); assignRoom(db, OWNER, p.id, rid(102));
  const q = book(db, std, "2030-03-12", "2030-03-14", { guest_name: "Blocks" }); assignRoom(db, OWNER, q.id, rid(102));
  const moved = modifyReservation(db, OWNER, p.id, { check_out: "2030-03-13" });
  assert.equal(moved.room_id, null); assert.equal(moved.released[0].reason, "room no longer free on the new dates"); assert.equal(moved.check_out, "2030-03-13");
});

test("group blocks (#18): a block holds rooms from public sale, pickup is tracked, cut-off releases the rest, over-block and bad rooming lists are refused atomically", async () => {
  const groups = await import("../src/groups.js");
  const { db, std } = hotel(5);
  const mk = (extra = {}) => groups.createGroup(db, OWNER, { name: "Rao-Mehta Wedding", contact_name: "Anita Rao", arrival: "2030-03-10", departure: "2030-03-13", cutoff_date: "2030-03-06", blocks: [{ room_type_id: std, rooms: 3, rate: 7000 }], ...extra });
  const g = mk();
  assert.match(g.code, /^G\d{6}$/); assert.equal(g.status, "tentative"); assert.ok(g.master_folio_id);
  const left = (from = "2030-03-10", to = "2030-03-13") => roomTypeAvailability(db, std, from, to).min_available;
  assert.equal(left(), 2, "3 of 5 rooms are held for the group");
  assert.equal(left("2030-03-09", "2030-03-10"), 5, "nights outside the block are untouched");
  assert.equal(code(() => mk({ name: "Too big", blocks: [{ room_type_id: std, rooms: 3, rate: 7000 }] })), "no_availability", "a second block cannot take rooms the first one holds");
  assert.equal(code(() => mk({ name: "Bad", cutoff_date: "2030-03-11" })), "bad_request", "cut-off must be before arrival");
  // transient sales cannot touch held rooms: two more rooms sell, the third is refused
  book(db, std, "2030-03-10", "2030-03-11"); book(db, std, "2030-03-10", "2030-03-11");
  assert.equal(code(() => book(db, std, "2030-03-10", "2030-03-11")), "no_availability");
  // rooming list: dry run reports, nothing is created; one bad row rejects the whole list
  const csv = "guest_name,room_type,adults,email\nAnita Rao,Standard,2,anita@example.test\nBhavesh Mehta,Standard,1,\n";
  const dry = groups.importRoomingList(db, OWNER, g.id, csv, { dryRun: true });
  assert.equal(dry.ok, true); assert.equal(dry.rows.length, 2); assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 0);
  const bad = (() => { try { groups.importRoomingList(db, OWNER, g.id, "guest_name,room_type\nOk Guest,Standard\n,Standard\nWrong Type,Penthouse\n"); } catch (e) { return e; } })();
  assert.equal(bad.code, "rooming_list_invalid"); assert.deepEqual(bad.extra.errors.map((e) => e.row), [3, 4]);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 0, "all or nothing");
  const done = groups.importRoomingList(db, OWNER, g.id, csv);
  assert.equal(done.created.length, 2);
  const detail = groups.groupDetail(db, g.id);
  assert.equal(detail.blocks[0].picked_peak, 2); assert.equal(detail.blocks[0].rooms, 3); assert.equal(detail.members.length, 2);
  assert.equal(left(), 0, "2 sold + 2 picked + 1 still held = 5");
  // a member books at the block rate and may use the group's own held room, but not more than the block
  const m = db.prepare("SELECT rate_per_night FROM reservations WHERE group_id = ? LIMIT 1").get(g.id); assert.equal(m.rate_per_night, 7000);
  assert.equal(groups.importRoomingList(db, OWNER, g.id, "guest_name,room_type\nThird,Standard\n").created.length, 1);
  assert.equal(code(() => groups.importRoomingList(db, OWNER, g.id, "guest_name,room_type\nFourth,Standard\n")), "block_full");
  // raising the block needs free inventory; lowering it cannot go below what is picked up
  assert.equal(code(() => groups.setBlock(db, OWNER, g.id, { room_type_id: std, rooms: 4, rate: 7000 })), "no_availability");
  assert.equal(code(() => groups.setBlock(db, OWNER, g.id, { room_type_id: std, rooms: 2, rate: 7000 })), "bad_request");
  // after the cut-off day the unpicked rooms go back on sale; picked rooms stay with the group
  const { db: d2, std: s2 } = hotel(5);
  const g2 = groups.createGroup(d2, OWNER, { name: "Conf", contact_name: "Org", arrival: "2030-03-10", departure: "2030-03-12", cutoff_date: "2030-03-06", blocks: [{ room_type_id: s2, rooms: 4, rate: 5000 }] });
  groups.importRoomingList(d2, OWNER, g2.id, "guest_name,room_type\nA,Standard\n");
  assert.equal(roomTypeAvailability(d2, s2, "2030-03-10", "2030-03-12").min_available, 1);
  setSetting(d2, "business_date", "2030-03-07");
  assert.equal(roomTypeAvailability(d2, s2, "2030-03-10", "2030-03-12").min_available, 4, "3 unpicked rooms released after the cut-off");
  assert.equal(groups.releaseTick(d2).released, 1); assert.equal(groups.releaseTick(d2).released, 0, "once");
  assert.ok(d2.prepare("SELECT 1 FROM audit_log WHERE action = 'group.released'").get());
  // cancelling a group cancels unarrived members and frees everything; in-house members are left alone
  const c = groups.cancelGroup(d2, OWNER, g2.id, { reason: "event cancelled" });
  assert.equal(c.cancelled_members, 1); assert.equal(roomTypeAvailability(d2, s2, "2030-03-10", "2030-03-12").min_available, 5);
  assert.equal(groups.groupDetail(d2, g2.id).group.status, "cancelled");
});

test("group master bill (#18): room nights route to the group's master folio when switched on, guests keep their own incidentals, audit controls still pass", async () => {
  const groups = await import("../src/groups.js");
  const { auditPack } = await import("../src/auditpack.js");
  const { runNightAudit } = await import("../src/billing.js");
  const { db, std } = hotel(3);
  const g = groups.createGroup(db, OWNER, { name: "Tour", contact_name: "Guide", arrival: D, departure: "2030-03-06", blocks: [{ room_type_id: std, rooms: 2, rate: 6000 }], master_room_billing: true });
  groups.importRoomingList(db, OWNER, g.id, "guest_name,room_type\nPax One,Standard\nPax Two,Standard\n");
  const members = db.prepare("SELECT id FROM reservations WHERE group_id = ? ORDER BY id").all(g.id);
  const rooms = db.prepare("SELECT id FROM rooms ORDER BY number").all();
  members.forEach((m, i) => checkIn(db, OWNER, m.id, rooms[i].id));
  postCharge(db, OWNER, { folio_id: getReservation(db, members[0].id).folios[0].id, dept: "minibar", description: "Minibar", unit_amount: 500 });
  runNightAudit(db, OWNER);
  const master = db.prepare("SELECT SUM(amount) a, COUNT(*) n FROM folio_lines WHERE folio_id = ? AND dept = 'room'").get(g.master_folio_id);
  assert.deepEqual([master.a, master.n], [12000, 2], "both nights on the master bill");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.reservation_id IN (?, ?) AND l.dept = 'room'").get(members[0].id, members[1].id).c, 0);
  assert.match(db.prepare("SELECT description FROM folio_lines WHERE folio_id = ? ORDER BY id LIMIT 1").get(g.master_folio_id).description, /Pax One|Pax Two/, "master lines name the guest");
  // a guest can check out with only incidentals to settle; the master stays open
  postPayment(db, OWNER, { folio_id: getReservation(db, members[0].id).folios[0].id, method: "cash", amount: 500 });
  checkOut(db, OWNER, members[0].id);
  assert.equal(getReservation(db, members[0].id).status, "checked_out");
  const pack = auditPack(db, D);
  assert.ok(pack.controls.every((c) => c.ok), JSON.stringify(pack.controls.filter((c) => !c.ok)));
  assert.equal(pack.ledgers.guest_ledger >= 12000, true, "the group master bill is part of the guest ledger");
  // switched off: nights go on the guest's own bill again
  groups.updateGroup(db, OWNER, g.id, { master_room_billing: false });
  runNightAudit(db, OWNER);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.reservation_id = ? AND l.dept = 'room'").get(members[1].id).c, 1);
});

test("packages and meal plans (#19): included packages split the nightly rate by department, extras add to it, basis per night / person / stay, tax per line, reopen reverses everything, bad setups refused", async () => {
  const pk = await import("../src/packages.js");
  const { runNightAudit } = await import("../src/billing.js");
  const { reopenLastAudit } = await import("../src/nightaudit.js");
  const { auditPack } = await import("../src/auditpack.js");
  const { db, std } = hotel(2);
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp) VALUES ('room', 'Room tax', 0, NULL, 1000)").run();
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp) VALUES ('restaurant', 'Food tax', 0, NULL, 500)").run();
  const bk = pk.createPackage(db, OWNER, { code: "BKFST", name: "Breakfast", dept: "restaurant", price: 800, per: "person_night" });
  const park = pk.createPackage(db, OWNER, { code: "PARK", name: "Parking", dept: "other", price: 500, per: "night" });
  const xfer = pk.createPackage(db, OWNER, { code: "XFER", name: "Airport transfer", dept: "transport", price: 3000, per: "stay" });
  assert.equal(code(() => pk.createPackage(db, OWNER, { code: "BKFST", name: "dup", dept: "other", price: 1, per: "night" })), "conflict");
  assert.equal(code(() => pk.createPackage(db, OWNER, { code: "X", name: "x", dept: "other", price: -1, per: "night" })), "bad_request");
  assert.equal(code(() => pk.createPackage(db, OWNER, { code: "Y", name: "y", dept: "other", price: 1, per: "week" })), "bad_request");
  const plan = Number(db.prepare("INSERT INTO rate_plans (code, name, adjust_type, adjust_value) VALUES ('BB', 'Bed and breakfast', 'none', 0)").run().lastInsertRowid);
  pk.setPlanPackage(db, OWNER, plan, bk.id, "included");
  const r = book(db, std, D, "2030-03-07", { rate_plan_id: plan, adults: 2, rate_per_night: 10000 });
  assert.deepEqual(pk.reservationPackages(db, r.id).map((p) => [p.code, p.mode]), [["BKFST", "included"]], "plan packages are copied onto the booking");
  pk.addReservationPackage(db, OWNER, r.id, park.id, "extra"); pk.addReservationPackage(db, OWNER, r.id, xfer.id, "extra");
  assert.equal(code(() => pk.addReservationPackage(db, OWNER, r.id, park.id, "extra")), "conflict");
  checkIn(db, OWNER, r.id, db.prepare("SELECT id FROM rooms ORDER BY number").get().id);
  runNightAudit(db, OWNER);
  const lines = (n) => db.prepare("SELECT dept, qty, amount, tax FROM folio_lines WHERE folio_id = ? AND kind = 'charge' AND business_date = ? ORDER BY dept").all(r.folio_id, n);
  assert.deepEqual(lines(D).map((l) => [l.dept, l.qty, l.amount, l.tax]), [["other", 1, 500, 0], ["restaurant", 2, 1600, 80], ["room", 1, 8400, 840], ["transport", 1, 3000, 0]]);
  runNightAudit(db, OWNER);
  assert.deepEqual(lines("2030-03-05").map((l) => [l.dept, l.amount]), [["other", 500], ["restaurant", 1600], ["room", 8400]], "stay-basis package only on the first night");
  assert.ok(auditPack(db, "2030-03-05").controls.every((c) => c.ok), JSON.stringify(auditPack(db, "2030-03-05").controls.filter((c) => !c.ok)));
  assert.equal(db.prepare("SELECT room_revenue FROM night_audits WHERE business_date = ?").get("2030-03-05").room_revenue, 8400, "audit room revenue is the room portion");
  // removing a package stops future postings and leaves history alone; reopen reverses room and package lines, and re-running posts them once
  pk.removeReservationPackage(db, OWNER, r.id, park.id);
  reopenLastAudit(db, OWNER, "testing a reopen");
  assert.equal(lines("2030-03-05").reduce((a, l) => a + l.amount + l.tax, 0), 0, "reversals cancel every room and package line of the reopened night");
  runNightAudit(db, OWNER);
  const net = Object.fromEntries(Object.entries(lines("2030-03-05").reduce((m, l) => ({ ...m, [l.dept]: (m[l.dept] ?? 0) + l.amount }), {})));
  assert.deepEqual(net, { other: 0, restaurant: 1600, room: 8400 }, "after the reopen the removed parking is not posted again, room and breakfast are posted once");
  // an included package that costs more than the nightly rate is refused
  const cheap = book(db, std, "2030-03-06", "2030-03-07", { rate_per_night: 1000, adults: 2, guest_name: "Cheap" });
  assert.equal(code(() => pk.addReservationPackage(db, OWNER, cheap.id, bk.id, "included")), "bad_request");
  assert.equal(pk.deactivatePackage(db, OWNER, xfer.id).active, 0); assert.equal(code(() => pk.addReservationPackage(db, OWNER, cheap.id, xfer.id, "extra")), "bad_request", "inactive packages cannot be added");
});

test("early check-in / late check-out fees (#22): tiers on the hotel clock, percent of the night or fixed, offered by the wizards, waivable with a reason, audited", async () => {
  const up = await import("../src/upsell.js");
  const { checkInPrep, checkInFull, checkOutPrep, checkOutFull } = await import("../src/frontdesk.js");
  const { db, std } = hotel(2);
  setSetting(db, "timezone", "UTC"); setSetting(db, "checkin_time", "14:00"); setSetting(db, "checkout_time", "12:00");
  up.setFeeTier(db, OWNER, { kind: "early_checkin", time: "08:00", fee_kind: "percent", value: 10000 });
  up.setFeeTier(db, OWNER, { kind: "early_checkin", time: "12:00", fee_kind: "percent", value: 5000 });
  up.setFeeTier(db, OWNER, { kind: "late_checkout", time: "12:00", fee_kind: "percent", value: 3000 });
  up.setFeeTier(db, OWNER, { kind: "late_checkout", time: "18:00", fee_kind: "fixed", value: 7000 });
  assert.equal(code(() => up.setFeeTier(db, OWNER, { kind: "early_checkin", time: "25:00", fee_kind: "fixed", value: 1 })), "bad_request");
  assert.equal(code(() => up.setFeeTier(db, OWNER, { kind: "nap", time: "10:00", fee_kind: "fixed", value: 1 })), "bad_request");
  const r = book(db, std, D, "2030-03-06", { rate_per_night: 10000 });
  const at = (h) => new Date(`${D}T${h}:00Z`);
  const f = (h) => up.earlyFee(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(r.id), at(h));
  assert.deepEqual([f("06:30").amount, f("10:00").amount, f("12:00").amount, f("13:59").amount, f("14:00").amount, f("15:00").amount], [10000, 5000, 0, 0, 0, 0], "before 08:00 a full night, before 12:00 half, else free");
  // the wizard offers it (and needs to open), a waiver needs a reason, charging posts a line on the folio
  const prep = checkInPrep(db, OWNER, r.id, at("10:00")); assert.equal(prep.early_fee.amount, 5000);
  assert.equal(code(() => checkInFull(db, OWNER, r.id, { room_id: db.prepare("SELECT id FROM rooms ORDER BY number").get().id, early_fee: { charge: false } }, { now: at("10:00") })), "bad_request");
  const done = checkInFull(db, OWNER, r.id, { room_id: db.prepare("SELECT id FROM rooms ORDER BY number").get().id, early_fee: { charge: true } }, { now: at("10:00") });
  assert.equal(done.status, "checked_in");
  const line = db.prepare("SELECT dept, amount FROM folio_lines WHERE folio_id = ? AND dept = 'early_checkin'").get(r.folio_id); assert.deepEqual([line.dept, line.amount], ["early_checkin", 5000]);
  // a waived fee posts nothing and is logged with its reason
  const r2 = book(db, std, D, "2030-03-06", { rate_per_night: 10000, guest_name: "Waived" });
  checkInFull(db, OWNER, r2.id, { room_id: db.prepare("SELECT id FROM rooms ORDER BY number DESC").get().id, early_fee: { charge: false, reason: "loyalty member" } }, { now: at("07:00") });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE folio_id = ? AND dept = 'early_checkin'").get(r2.folio_id).c, 0);
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'fee.waived'").get().detail, /loyalty member/);
  // late check-out: 12:30 -> 30% of the last night, 19:00 -> fixed 70.00; on time -> nothing; the checkout wizard asks
  setSetting(db, "business_date", "2030-03-05"); // the booked departure day is the next one; leaving late on a normal day is not a late check-out
  assert.equal(checkOutPrep(db, r.id, new Date("2030-03-05T15:00:00Z")).late_fee.amount, 0, "only on the booked departure date");
  setSetting(db, "business_date", "2030-03-06");
  const L = (h) => up.lateFee(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(r.id), new Date(`2030-03-06T${h}:00Z`));
  assert.deepEqual([L("11:00").amount, L("12:30").amount, L("19:00").amount], [0, 3000, 7000]);
  const co = checkOutPrep(db, r.id, new Date("2030-03-06T13:00:00Z")); assert.equal(co.late_fee.amount, 3000);
  assert.equal(co.checklist.find((c) => c.key === "late_fee").blocking, false);
  postPayment(db, OWNER, { folio_id: r.folio_id, method: "cash", amount: 5000 + 3000 });
  assert.equal(checkOutFull(db, OWNER, r.id, { late_fee: { charge: true }, payment: { method: "cash" } }, { now: new Date("2030-03-06T13:00:00Z") }).status, "checked_out");
  assert.equal(db.prepare("SELECT COALESCE(SUM(amount),0) s FROM folio_lines WHERE folio_id = ? AND dept = 'late_checkout'").get(r.folio_id).s, 3000);
});

test("upgrades (#22): offers with price difference and availability; paid or complimentary; in-house guests move rooms; reporting shows the delta", async () => {
  const up = await import("../src/upsell.js");
  const { db, std } = hotel(1);
  const dlx = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Deluxe', 15000, 2, 1)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(dlx); db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('202', ?)").run(dlx);
  const r = book(db, std, D, "2030-03-06", { rate_per_night: 10000 });
  const offers = up.upgradeOffers(db, r.id);
  assert.equal(offers.length, 1); assert.deepEqual([offers[0].name, offers[0].new_rate, offers[0].difference_per_night, offers[0].total_difference], ["Deluxe", 15000, 5000, 10000]);
  // fill the Deluxe rooms for those nights: no offer
  book(db, dlx, D, "2030-03-06", { guest_name: "X" }); book(db, dlx, D, "2030-03-06", { guest_name: "Y" });
  assert.equal(up.upgradeOffers(db, r.id).length, 0);
  // complimentary upgrade keeps the rate; a paid one reprices; both audited with the delta
  const { db: d2, std: s2 } = hotel(2);
  const dx = Number(d2.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Deluxe', 15000, 2, 1)").run().lastInsertRowid);
  d2.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(dx);
  const a = book(d2, s2, D, "2030-03-06", { rate_per_night: 10000 }), b = book(d2, s2, D, "2030-03-06", { rate_per_night: 10000, guest_name: "Pay" });
  const free = up.upgradeReservation(d2, OWNER, a.id, { room_type_id: dx, mode: "complimentary", reason: "service recovery" });
  assert.equal(free.room_type, "Deluxe"); assert.equal(free.rate_per_night, 10000);
  assert.equal(code(() => up.upgradeReservation(d2, OWNER, b.id, { room_type_id: dx, mode: "paid" })), "no_availability", "the only deluxe room is taken");
  const e = up.upsellReport(d2, "2000-01-01", "2999-12-31");
  assert.deepEqual([e.upgrades.count, e.upgrades.complimentary, e.upgrades.revenue_delta], [1, 1, 0]);
  assert.equal(code(() => up.upgradeReservation(d2, OWNER, b.id, { room_type_id: s2, mode: "paid" })), "bad_request", "not an upgrade");
  assert.equal(code(() => up.upgradeReservation(d2, OWNER, b.id, { room_type_id: dx, mode: "complimentary" })), "bad_request", "complimentary needs a reason");
  // an in-house guest is moved to a room of the new type
  const { db: d3, std: s3 } = hotel(1);
  const dy = Number(d3.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Deluxe', 15000, 2, 1)").run().lastInsertRowid);
  const rm = Number(d3.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(dy).lastInsertRowid);
  const c = book(d3, s3, D, "2030-03-07", { rate_per_night: 10000 }); checkIn(d3, OWNER, c.id, d3.prepare("SELECT id FROM rooms WHERE number = '101'").get().id);
  assert.equal(code(() => up.upgradeReservation(d3, OWNER, c.id, { room_type_id: dy, mode: "paid" })), "bad_request", "in-house needs a room");
  const moved = up.upgradeReservation(d3, OWNER, c.id, { room_type_id: dy, mode: "paid", room_id: rm });
  assert.equal(moved.room_number, "201"); assert.equal(moved.rate_per_night, 15000);
  const rep = up.upsellReport(d3, "2000-01-01", "2999-12-31"); assert.deepEqual([rep.upgrades.count, rep.upgrades.revenue_delta], [1, 5000 * 3]);
});

test("occupancy and length-of-stay pricing (#26): extra adults and children on top of the rate, LOS tiers off the rate, both visible in quotes and bookings, repricing when guests change", async () => {
  const pr = await import("../src/pricing.js");
  const { updateRoomType } = await import("../src/floorplan.js");
  const { modifyReservation } = await import("../src/stays.js");
  const { db, std } = hotel(3);
  db.prepare("UPDATE room_types SET base_rate = 10000, max_adults = 4, max_children = 2 WHERE id = ?").run(std);
  // nothing configured: the rate does not depend on who sleeps there
  assert.equal(pr.quote(db, std, null, D, "2030-03-06", { adults: 3, children: 1 })[0].rate, 10000);
  updateRoomType(db, OWNER, std, { included_adults: 2, included_children: 0, extra_adult_rate: 2500, extra_child_rate: 1000 });
  const q = (occ, co = "2030-03-06") => pr.quote(db, std, null, D, co, occ);
  assert.deepEqual([q({ adults: 1, children: 0 })[0].rate, q({ adults: 2, children: 0 })[0].rate, q({ adults: 3, children: 0 })[0].rate, q({ adults: 3, children: 1 })[0].rate], [10000, 10000, 12500, 13500]);
  assert.equal(q({ adults: 2, children: 2 })[0].rate, 12000, "children beyond the included number pay the child rate");
  assert.deepEqual(q({ adults: 3, children: 0 })[0], { date: D, rate: 12500, base: 10000, extra: 2500, los_pct_bp: 0 });
  assert.equal(code(() => updateRoomType(db, OWNER, std, { extra_adult_rate: -1 })), "bad_request");
  // length of stay: the longest matching tier wins; a specific room type beats a general one; applies to the rate, extras are not discounted
  pr.addLosTier(db, OWNER, { min_nights: 3, pct_bp: 1000 }); pr.addLosTier(db, OWNER, { min_nights: 7, pct_bp: 2000 }); pr.addLosTier(db, OWNER, { min_nights: 3, pct_bp: 1500, room_type_id: std });
  assert.equal(q({ adults: 2, children: 0 }, "2030-03-05")[0].rate, 10000, "1 night: no tier");
  assert.deepEqual(q({ adults: 3, children: 0 }, "2030-03-07")[0], { date: D, rate: 8500 + 2500, base: 10000, extra: 2500, los_pct_bp: 1500 }, "3 nights: the room-type tier (15%) beats the general one (10%)");
  assert.equal(q({ adults: 2, children: 0 }, "2030-03-12")[0].rate, 8000, "8 nights: the 7-night tier (20%) is the longest");
  assert.equal(code(() => pr.addLosTier(db, OWNER, { min_nights: 1, pct_bp: 1000 })), "bad_request"); assert.equal(code(() => pr.addLosTier(db, OWNER, { min_nights: 3, pct_bp: 10001 })), "bad_request");
  // a booking is priced for its guests; adding a guest reprices the nights not yet billed; a flat rate ignores all of it
  const r = book(db, std, D, "2030-03-07", { adults: 3 });
  assert.equal(getReservation(db, r.id).rate_per_night, 11000);
  const m = modifyReservation(db, OWNER, r.id, { adults: 4 });
  assert.equal(m.rate_per_night, 13500, "a 4th adult: 8500 + 2 x 2500");
  const flat = book(db, std, D, "2030-03-07", { adults: 4, rate_per_night: 7777, guest_name: "Flat" });
  assert.equal(getReservation(db, flat.id).rate_per_night, 7777);
  assert.equal(code(() => pr.removeLosTier(db, OWNER, 9999)), "not_found");
  pr.removeLosTier(db, OWNER, pr.listLosTiers(db).find((t) => t.min_nights === 7).id);
  assert.equal(q({ adults: 2, children: 0 }, "2030-03-12")[0].rate, 8500, "after removing the 7-night tier the 3-night tier applies");
});

test("bulk rates and restrictions (#26): one edit covers many room types and dates, grid shows the result, clearing reopens sales without touching other dates", async () => {
  const pr = await import("../src/pricing.js");
  const { db, std } = hotel(2);
  const dlx = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Deluxe', 15000, 2, 1)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(dlx);
  // weekend rates for both types over two weeks (Fri/Sat = bits 4 and 5), plus a minimum stay and a stop-sell
  const mon = "2030-03-04";
  pr.bulkEdit(db, OWNER, { room_type_ids: [std, dlx], from: "2030-03-04", to: "2030-03-17", dow_mask: 0b0110000, rate: 12345 });
  pr.bulkEdit(db, OWNER, { room_type_ids: [std], from: "2030-03-06", to: "2030-03-08", min_los: 2 });
  pr.bulkEdit(db, OWNER, { room_type_ids: [dlx], from: "2030-03-10", to: "2030-03-10", stop_sell: true });
  const grid = pr.rateGrid(db, mon, 14);
  const s = grid.types.find((t) => t.room_type_id === std), d = grid.types.find((t) => t.room_type_id === dlx);
  assert.equal(grid.dates.length, 14); assert.equal(s.days[0].rate, 10000, "Monday keeps the base rate"); assert.equal(s.days[4].rate, 12345, "Friday"); assert.equal(s.days[5].rate, 12345, "Saturday"); assert.equal(s.days[6].rate, 10000);
  assert.equal(d.days[4].rate, 12345);
  assert.deepEqual([s.days[2].min_los, s.days[1].min_los], [2, null]);
  assert.equal(d.days[6].stop_sell, true); assert.equal(d.days[5].stop_sell, false);
  assert.equal(code(() => pr.checkRestrictions(db, dlx, null, "2030-03-10", "2030-03-11")), "restricted");
  // clearing the stop-sell in the middle of a longer restriction splits it and leaves the rest
  pr.bulkEdit(db, OWNER, { room_type_ids: [dlx], from: "2030-03-12", to: "2030-03-14", stop_sell: true });
  pr.bulkEdit(db, OWNER, { room_type_ids: [dlx], from: "2030-03-13", to: "2030-03-13", clear: true });
  const g2 = pr.rateGrid(db, mon, 14).types.find((t) => t.room_type_id === dlx);
  assert.deepEqual([g2.days[8].stop_sell, g2.days[9].stop_sell, g2.days[10].stop_sell], [true, false, true]);
  // validation
  assert.equal(code(() => pr.bulkEdit(db, OWNER, { room_type_ids: [], from: mon, to: mon, rate: 1 })), "bad_request");
  assert.equal(code(() => pr.bulkEdit(db, OWNER, { room_type_ids: [std], from: mon, to: "2031-12-31", rate: 1 })), "bad_request", "at most 366 days per edit");
  assert.equal(code(() => pr.bulkEdit(db, OWNER, { room_type_ids: [std], from: mon, to: mon })), "bad_request", "an edit must change something");
  assert.equal(code(() => pr.bulkEdit(db, OWNER, { room_type_ids: [std], from: mon, to: mon, clear: true, dow_mask: 1 })), "bad_request", "clear works on whole days only");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'rates.bulk'").get().c, 5);
  // a bulk rate is what a booking pays
  assert.equal(pr.quote(db, std, null, "2030-03-08", "2030-03-09")[0].rate, 12345);
});

test("guest tags and room preferences (#21): cleaned tags, room preferences become the default for new bookings, survive a merge", async () => {
  const { updateGuest, guestProfile } = await import("../src/guests.js");
  const { mergeGuests } = await import("../src/guestmerge.js");
  const { db, std } = hotel(2);
  const a = book(db, std, D, "2030-03-05", { guest_name: "Regular One", email: "reg@example.test" }); const ga = getReservation(db, a.id).guest_id;
  updateGuest(db, OWNER, ga, { tags: "Vegetarian, early riser", room_prefs: "High Floor, quiet" });
  assert.equal(guestProfile(db, ga).guest.tags, "vegetarian,early_riser"); assert.equal(guestProfile(db, ga).guest.room_prefs, "high_floor,quiet");
  assert.equal(code(() => updateGuest(db, OWNER, ga, { tags: "bad;tag" })), "bad_request");
  // a new booking for the same guest inherits the room preferences unless it names its own
  const b = book(db, std, "2030-03-10", "2030-03-11", { guest_id: ga });
  assert.equal(db.prepare("SELECT prefs FROM reservations WHERE id = ?").get(b.id).prefs, "high_floor,quiet");
  const c = book(db, std, "2030-03-12", "2030-03-13", { guest_id: ga, prefs: "sea_view" });
  assert.equal(db.prepare("SELECT prefs FROM reservations WHERE id = ?").get(c.id).prefs, "sea_view");
  // merging keeps the kept guest's tags and fills them from the other when empty
  const other = book(db, std, "2030-03-14", "2030-03-15", { guest_name: "Reg One", email: "reg@example.test" }); const go = getReservation(db, other.id).guest_id;
  updateGuest(db, OWNER, go, { tags: "late_checkout" });
  mergeGuests(db, OWNER, ga, go);
  assert.equal(guestProfile(db, ga).guest.tags, "vegetarian,early_riser,late_checkout");
});

test("companions (#21): recorded per booking with the ID encrypted and masked, shown on the registration card, bounded, audited", async () => {
  const pii = await import("../src/pii.js");
  const gd = await import("../src/guestdata.js");
  const { registrationCardHtml } = await import("../src/docs.js");
  const { db, std } = hotel(1);
  const r = book(db, std, D, "2030-03-06", { adults: 2, children: 1 });
  process.env.PII_KEY = "a-long-operator-held-secret";
  try {
    const c1 = gd.addCompanion(db, OWNER, r.id, { name: "Rahul Rao", relation: "spouse", age: 41, nationality: "India", id_number: "AADH-1234-5678" });
    gd.addCompanion(db, OWNER, r.id, { name: "Tia Rao", relation: "child", age: 7 });
    assert.match(db.prepare("SELECT id_number FROM guest_companions WHERE id = ?").get(c1.id).id_number, /^pii1:/, "ID stored encrypted");
    const list = gd.listCompanions(db, r.id);
    assert.deepEqual(list.map((c) => [c.name, c.relation, c.age]), [["Rahul Rao", "spouse", 41], ["Tia Rao", "child", 7]]);
    assert.equal(list[0].id_number, "••••5678"); assert.doesNotMatch(JSON.stringify(list), /1234/);
    const card = registrationCardHtml(db, r.id, OWNER);
    assert.match(card, /Accompanying guests/); assert.match(card, /Rahul Rao/); assert.match(card, /AADH-1234-5678/, "the printed card carries the full ID, audited");
    const logged = db.prepare("SELECT detail FROM audit_log WHERE action = 'pii.view' ORDER BY id DESC LIMIT 1").get().detail; assert.match(logged, /companions/); assert.doesNotMatch(logged, /1234/);
    assert.equal(code(() => gd.addCompanion(db, OWNER, r.id, { name: "" })), "bad_request");
    assert.equal(code(() => gd.addCompanion(db, OWNER, r.id, { name: "X", age: 200 })), "bad_request");
    assert.equal(code(() => gd.addCompanion(db, OWNER, 9999, { name: "X" })), "not_found");
    gd.removeCompanion(db, OWNER, r.id, c1.id); assert.equal(gd.listCompanions(db, r.id).length, 1);
    assert.equal(code(() => gd.removeCompanion(db, OWNER, r.id, c1.id)), "not_found");
    for (let i = 0; i < 18; i++) gd.addCompanion(db, OWNER, r.id, { name: "P" + i });
    assert.equal(code(() => gd.addCompanion(db, OWNER, r.id, { name: "Too many" })), "bad_request", "at most 19 companions");
  } finally { delete process.env.PII_KEY; }
});

test("consent ledger (#21): append-only grants and withdrawals per purpose, current state, desk and online sources, kept through a merge, in the data export", async () => {
  const gd = await import("../src/guestdata.js");
  const { updateGuest, exportGuestData } = await import("../src/guests.js");
  const { mergeGuests } = await import("../src/guestmerge.js");
  const { db, std } = hotel(1);
  const r = book(db, std, D, "2030-03-06", { guest_name: "Consent Guest", email: "c@example.test" }); const g = getReservation(db, r.id).guest_id;
  assert.deepEqual(gd.consentState(db, g).purposes.marketing_email, { granted: false, at: null, source: null }, "no event means no consent");
  assert.equal(gd.hasConsent(db, g, "marketing_email"), false);
  gd.recordConsent(db, OWNER, g, { purpose: "marketing_email", granted: true, source: "desk", note: "ticked on the form" });
  assert.equal(gd.hasConsent(db, g, "marketing_email"), true);
  gd.recordConsent(db, OWNER, g, { purpose: "marketing_email", granted: false, source: "desk", note: "replied STOP" });
  assert.equal(gd.hasConsent(db, g, "marketing_email"), false, "the latest event wins");
  const st = gd.consentState(db, g); assert.equal(st.history.filter((h) => h.purpose === "marketing_email").length, 2, "history keeps both events");
  assert.equal(code(() => gd.recordConsent(db, OWNER, g, { purpose: "telepathy", granted: true, source: "desk" })), "bad_request");
  assert.equal(code(() => gd.recordConsent(db, OWNER, g, { purpose: "marketing_sms", granted: true, source: "carrier pigeon" })), "bad_request");
  // the ledger cannot be edited or deleted, even directly
  assert.throws(() => db.prepare("UPDATE consent_events SET granted = 1").run(), /append-only/);
  assert.throws(() => db.prepare("DELETE FROM consent_events").run(), /append-only/);
  // the existing "guest has consented" tick on the profile records a data-processing event
  updateGuest(db, OWNER, g, { consent: true });
  assert.equal(gd.hasConsent(db, g, "data_processing"), true);
  assert.equal(gd.consentState(db, g).history.find((h) => h.purpose === "data_processing").source, "desk");
  // a merge moves the history to the kept profile; the export includes it
  const r2 = book(db, std, "2030-03-10", "2030-03-11", { guest_name: "Consent Guest B", email: "c@example.test" }); const g2 = getReservation(db, r2.id).guest_id;
  gd.recordConsent(db, OWNER, g2, { purpose: "marketing_sms", granted: true, source: "online" });
  mergeGuests(db, OWNER, g, g2);
  assert.equal(gd.hasConsent(db, g, "marketing_sms"), true);
  const exp = exportGuestData(db, OWNER, g); assert.ok(exp.consents.history.length >= 4);
});

test("companions are erased with their guest and their IDs go with the retention purge (#21)", async () => {
  const gd = await import("../src/guestdata.js");
  const pii = await import("../src/pii.js");
  const { eraseGuest } = await import("../src/guests.js");
  const { cancelReservation } = await import("../src/stays.js");
  process.env.PII_KEY = "a-long-operator-held-secret";
  try {
    const { db, std } = hotel(2);
    const a = book(db, std, D, "2030-03-06", { guest_name: "Erase Me" });
    gd.addCompanion(db, OWNER, a.id, { name: "Plus One", relation: "friend", age: 30, nationality: "India", id_number: "ZZ-1" });
    cancelReservation(db, OWNER, a.id, { fee: 0 });
    eraseGuest(db, OWNER, getReservation(db, a.id).guest_id, { reason: "request" });
    const c = db.prepare("SELECT * FROM guest_companions WHERE reservation_id = ?").get(a.id);
    assert.deepEqual([c.name, c.relation, c.age, c.nationality, c.id_number], ["Erased guest", "", null, "", ""]);
    const b = book(db, std, D, "2030-03-06", { guest_name: "Leaves Soon" });
    gd.addCompanion(db, OWNER, b.id, { name: "Kept Name", id_number: "ZZ-2" });
    checkIn(db, OWNER, b.id, db.prepare("SELECT id FROM rooms ORDER BY number").get().id); checkOut(db, OWNER, b.id);
    setSetting(db, "business_date", "2032-01-01");
    assert.equal(pii.purgeIdData(db, OWNER, 365).purged, 1, "a guest whose only stored ID is a companion's is still purged");
    assert.equal(pii.purgeIdData(db, OWNER, 365).purged, 0, "once");
    const k = db.prepare("SELECT name, id_number FROM guest_companions WHERE reservation_id = ?").get(b.id);
    assert.deepEqual([k.name, k.id_number], ["Kept Name", ""], "the name stays with the stay record, the ID is blanked");
  } finally { delete process.env.PII_KEY; }
});

test("ledger roll-forward (#23): opening + movements = closing by day for folios and the city ledger; the stored closing is checked against the lines and fails when a past day is touched", async () => {
  const lg = await import("../src/ledger.js");
  const { auditPack } = await import("../src/auditpack.js");
  const { runNightAudit, postCharge: pc, postPayment: pp } = await import("../src/billing.js");
  const { directBill, receiveArPayment } = await import("../src/finance.js");
  const { db, std } = hotel(2);
  const acct = Number(db.prepare("INSERT INTO accounts (name, type, credit_limit, terms_days, commission_bp) VALUES ('Northwind', 'corporate', 0, 30, 0)").run().lastInsertRowid);
  const rid = (n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(String(n)).id;
  const a = book(db, std, D, "2030-03-08", { rate_per_night: 10000, account_id: acct }), b = book(db, std, D, "2030-03-08", { rate_per_night: 20000, guest_name: "Cash Guest" });
  checkIn(db, OWNER, a.id, rid(101)); checkIn(db, OWNER, b.id, rid(102));
  runNightAudit(db, OWNER); // D: two nights posted, 30000 charged
  pp(db, OWNER, { folio_id: b.folio_id, method: "cash", amount: 5000 }); // 03-05
  runNightAudit(db, OWNER); // 03-05: another 30000
  directBill(db, OWNER, a.folio_id); // 03-06 (open day): 20000 moves to the city ledger
  // day 1
  let d1 = lg.rollForward(db, D);
  assert.deepEqual([d1.folios.opening, d1.folios.charges, d1.folios.payments, d1.folios.to_city, d1.folios.closing], [0, 30000, 0, 0, 30000]);
  assert.deepEqual([d1.city.opening, d1.city.in, d1.city.received, d1.city.closing], [0, 0, 0, 0]);
  const d2 = lg.rollForward(db, "2030-03-05");
  assert.deepEqual([d2.folios.opening, d2.folios.charges, d2.folios.payments, d2.folios.closing], [30000, 30000, 5000, 55000]);
  const d3 = lg.rollForward(db, "2030-03-06");
  assert.deepEqual([d3.folios.opening, d3.folios.to_city, d3.folios.closing, d3.city.in, d3.city.closing], [55000, 20000, 35000, 20000, 20000]);
  assert.equal(d3.ok, true);
  receiveArPayment(db, OWNER, db.prepare("SELECT id FROM ar_entries").get().id, { amount: 5000, method: "bank" });
  const d3b = lg.rollForward(db, "2030-03-06"); assert.deepEqual([d3b.city.received, d3b.city.closing], [5000, 15000]);
  assert.equal(d3b.total.closing, d3b.folios.closing + d3b.city.closing);
  // the audit stored its closing balances; the pack checks them against the lines
  const stored = db.prepare("SELECT business_date, closing_folios, closing_city FROM night_audits ORDER BY business_date").all();
  assert.deepEqual(stored.map((s) => [s.business_date, s.closing_folios, s.closing_city]), [[D, 30000, 0], ["2030-03-05", 55000, 0]]);
  const pack = auditPack(db, "2030-03-05");
  assert.ok(pack.roll_forward.ok); assert.equal(pack.controls.find((c) => /roll-forward|stored/i.test(c.name)).ok, true);
  assert.ok(pack.controls.every((c) => c.ok), JSON.stringify(pack.controls.filter((c) => !c.ok)));
  // a charge slipped into a day that was already closed is caught
  db.prepare("INSERT INTO folio_lines (folio_id, kind, business_date, dept, description, qty, amount, tax, created_at) VALUES (?, 'charge', '2030-03-05', 'other', 'backdated', 1, 999, 0, ?)").run(b.folio_id, new Date().toISOString());
  const bad = auditPack(db, "2030-03-05");
  assert.equal(bad.controls.find((c) => /stored/i.test(c.name)).ok, false); assert.equal(bad.all_controls_pass, false);
  // the printable page carries the roll-forward
  const { auditPackHtml } = await import("../src/auditpack.js");
  assert.match(auditPackHtml(db, "2030-03-05"), /Ledger roll-forward/);
  void pc;
});

test("booking terms are fixed at booking time (#20): changing the hotel default or a rate plan does not rewrite existing bookings; plans can be edited; default deposits are enforced", async () => {
  const { feeNow, enforceDeposits } = await import("../src/policy.js");
  const { updateRatePlan } = await import("../src/pricing.js");
  const { cancelReservation } = await import("../src/stays.js");
  const { db, std } = hotel(6);
  setSetting(db, "timezone", "UTC"); setSetting(db, "checkin_time", "14:00");
  setSetting(db, "default_policy", JSON.stringify({ cancel_free_hours: 48, cancel_fee_kind: "first_night", noshow_fee_kind: "first_night" }));
  const a = book(db, std, "2030-03-20", "2030-03-22", { rate_per_night: 10000 });
  const late = new Date("2030-03-19T12:00:00Z"); // 26 hours before arrival: inside the 48 h window
  assert.equal(feeNow(db, getReservation(db, a.id), late).cancel_fee, 10000);
  setSetting(db, "default_policy", JSON.stringify({ cancel_free_hours: 0, cancel_fee_kind: "percent", cancel_fee_value: 10000, noshow_fee_kind: "none" }));
  assert.equal(feeNow(db, getReservation(db, a.id), late).cancel_fee, 10000, "the old booking keeps its terms (first night)");
  assert.equal(feeNow(db, getReservation(db, a.id), late).policy.source, "booking terms");
  const b = book(db, std, "2030-03-20", "2030-03-22", { rate_per_night: 10000, guest_name: "New terms" });
  assert.equal(feeNow(db, getReservation(db, b.id), new Date("2030-03-20T15:00:00Z")).cancel_fee, 20000, "a new booking gets the new default (free until arrival, then 100% of the stay)");
  assert.equal(feeNow(db, getReservation(db, b.id), new Date("2030-03-20T15:00:00Z")).noshow_fee, 0);
  // editing a rate plan changes new bookings only
  const plan = Number(db.prepare("INSERT INTO rate_plans (code, name, adjust_type, adjust_value, cancel_free_hours, cancel_fee_kind, cancel_fee_value) VALUES ('FLEX', 'Flexible', 'none', 0, 24, 'fixed', 5000)").run().lastInsertRowid);
  const c = book(db, std, "2030-03-20", "2030-03-21", { rate_per_night: 10000, rate_plan_id: plan, guest_name: "Flex" });
  updateRatePlan(db, OWNER, plan, { name: "Flexible plus", cancel_fee_kind: "fixed", cancel_fee_value: 9000, cancel_free_hours: 24 });
  assert.equal(feeNow(db, getReservation(db, c.id), new Date("2030-03-20T01:00:00Z")).cancel_fee, 5000, "booked before the edit: old terms");
  const d = book(db, std, "2030-03-20", "2030-03-21", { rate_per_night: 10000, rate_plan_id: plan, guest_name: "Flex2" });
  assert.equal(feeNow(db, getReservation(db, d.id), new Date("2030-03-20T01:00:00Z")).cancel_fee, 9000);
  assert.equal(db.prepare("SELECT name FROM rate_plans WHERE id = ?").get(plan).name, "Flexible plus");
  assert.equal(code(() => updateRatePlan(db, OWNER, plan, { cancel_fee_kind: "bribe" })), "bad_request");
  assert.equal(code(() => updateRatePlan(db, OWNER, 9999, { name: "x" })), "not_found");
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'rate_plan.update'").get());
  // a deposit in the hotel default is enforced even for bookings with no rate plan
  setSetting(db, "default_policy", JSON.stringify({ deposit_bp: 5000, deposit_due_hours: 1 }));
  const e = book(db, std, "2030-04-20", "2030-04-22", { rate_per_night: 10000, guest_name: "Needs deposit" });
  assert.equal(enforceDeposits(db, cancelReservation, new Date(Date.now() + 3 * 3600_000)), 1);
  assert.equal(getReservation(db, e.id).status, "cancelled");
});

test("Stripe gateway adapter (#27): payment link, signed webhook posts the payment once, expiry, refunds with caps and idempotency; keys only from the environment (stubbed HTTP, never run against Stripe)", async () => {
  const sp = await import("../src/stripe.js");
  const { db, std } = hotel(1);
  setSetting(db, "currency", "USD"); setSetting(db, "public_base_url", "https://hotel.example.test");
  const r = book(db, std, D, "2030-03-06", { rate_per_night: 10000 });
  const calls = [];
  const stub = (responses) => async (url, init) => { calls.push({ url, init }); const next = responses.shift(); return { ok: next.status < 400, status: next.status, text: async () => JSON.stringify(next.body) }; };
  // not configured without the key; the key is never read from the database
  delete process.env.STRIPE_SECRET_KEY; delete process.env.STRIPE_WEBHOOK_SECRET;
  await assert.rejects(() => sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 5000, description: "Deposit" }, { fetchImpl: stub([]) }), { code: "not_configured" });
  process.env.STRIPE_SECRET_KEY = "sk_test_unit"; process.env.STRIPE_WEBHOOK_SECRET = "whsec_unit";
  try {
    assert.deepEqual(sp.stripeStatus(), { configured: true, webhook: true, hosted: false });
    const link = await sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 5000, description: "Deposit for R1" }, { fetchImpl: stub([{ status: 200, body: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" } }]) });
    assert.equal(link.url, "https://checkout.stripe.com/c/pay/cs_test_1");
    const sent = calls[0]; assert.equal(sent.url, "https://api.stripe.com/v1/checkout/sessions"); assert.equal(sent.init.method, "POST"); assert.match(sent.init.headers.authorization, /^Bearer sk_test_unit$/);
    const form = new URLSearchParams(sent.init.body);
    assert.deepEqual([form.get("mode"), form.get("line_items[0][price_data][currency]"), form.get("line_items[0][price_data][unit_amount]"), form.get("metadata[folio_id]")], ["payment", "usd", "5000", String(r.folio_id)]);
    assert.match(form.get("success_url"), /^https:\/\/hotel\.example\.test\//);
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM settings").all()), /sk_test_unit/, "the key is not stored");
    assert.equal(db.prepare("SELECT status, provider, amount FROM payment_requests WHERE external_id = 'cs_test_1'").get().status, "pending");
    // gateway errors are reported, nothing is stored
    await assert.rejects(() => sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 100, description: "x" }, { fetchImpl: stub([{ status: 402, body: { error: { message: "Your card was declined" } } }]) }), /declined/);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM payment_requests").get().c, 1);
    // webhook: signature, timestamp tolerance, amount check, posted once, refund-able
    const evt = (type, obj) => JSON.stringify({ id: "evt_" + Math.random(), type, data: { object: obj } });
    const sign = (body, t = Math.floor(Date.now() / 1000), secret = "whsec_unit") => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
    const done = evt("checkout.session.completed", { id: "cs_test_1", payment_status: "paid", amount_total: 5000, payment_intent: "pi_test_1" });
    assert.throws(() => sp.handleStripeWebhook(db, done, "t=1,v1=00"), { code: "bad_signature" });
    assert.throws(() => sp.handleStripeWebhook(db, done, sign(done, Math.floor(Date.now() / 1000) - 3600)), { code: "bad_signature" }, "old timestamps are refused");
    assert.throws(() => sp.handleStripeWebhook(db, done, sign(done, undefined, "whsec_other")), { code: "bad_signature" });
    const wrongAmount = evt("checkout.session.completed", { id: "cs_test_1", payment_status: "paid", amount_total: 4000, payment_intent: "pi_x" });
    assert.throws(() => sp.handleStripeWebhook(db, wrongAmount, sign(wrongAmount)), { code: "amount_mismatch" });
    assert.equal(sp.handleStripeWebhook(db, done, sign(done)).status, "paid");
    assert.equal(sp.handleStripeWebhook(db, done, sign(done)).status, "already_paid", "a repeated event posts nothing");
    assert.equal(db.prepare("SELECT COALESCE(SUM(amount),0) s FROM folio_lines WHERE folio_id = ? AND kind = 'payment' AND method = 'card'").get(r.folio_id).s, 5000);
    const other = evt("charge.dispute.created", {}); assert.equal(sp.handleStripeWebhook(db, other, sign(other)).status, "ignored", "an unrelated event with a valid signature is ignored");
    // refunds: capped at what was paid, one call to Stripe per refund, idempotency key, folio line posted
    const reqId = db.prepare("SELECT id FROM payment_requests WHERE external_id = 'cs_test_1'").get().id;
    calls.length = 0;
    const ref = await sp.refundStripePayment(db, OWNER, reqId, { amount: 2000 }, { fetchImpl: stub([{ status: 200, body: { id: "re_1", status: "succeeded" } }]) });
    assert.equal(ref.refunded, 2000); const rf = new URLSearchParams(calls[0].init.body); assert.deepEqual([calls[0].url, rf.get("payment_intent"), rf.get("amount")], ["https://api.stripe.com/v1/refunds", "pi_test_1", "2000"]);
    assert.ok(calls[0].init.headers["idempotency-key"]);
    assert.equal(db.prepare("SELECT COALESCE(SUM(amount),0) s FROM folio_lines WHERE folio_id = ? AND kind = 'payment'").get(r.folio_id).s, 3000, "the folio shows the refund");
    await assert.rejects(() => sp.refundStripePayment(db, OWNER, reqId, { amount: 3500 }, { fetchImpl: stub([]) }), { code: "refund_exceeds_payment" });
    await assert.rejects(() => sp.refundStripePayment(db, OWNER, reqId, { amount: 1000 }, { fetchImpl: stub([{ status: 400, body: { error: { message: "charge already refunded" } } }]) }), /already refunded/);
    assert.equal(db.prepare("SELECT refunded FROM payment_requests WHERE id = ?").get(reqId).refunded, 2000, "a failed refund changes nothing");
    // an expired session is closed without posting anything
    await sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 900, description: "Late" }, { fetchImpl: stub([{ status: 200, body: { id: "cs_test_2", url: "https://checkout.stripe.com/c/pay/cs_test_2" } }]) });
    const exp = evt("checkout.session.expired", { id: "cs_test_2" }); assert.equal(sp.handleStripeWebhook(db, exp, sign(exp)).status, "cancelled");
    // zero-decimal currencies pass the amount as is; the webhook is off without its secret
    delete process.env.STRIPE_WEBHOOK_SECRET;
    assert.throws(() => sp.handleStripeWebhook(db, done, sign(done)), { code: "not_configured" });
  } finally { delete process.env.STRIPE_SECRET_KEY; delete process.env.STRIPE_WEBHOOK_SECRET; }
});

test("channel feed carries rates and restrictions (#32): full snapshot per room type and day, coalesced, queued when rates change, signed delivery", async () => {
  const ch = await import("../src/channels.js");
  const pr = await import("../src/pricing.js");
  const { dispatch } = await import("../src/api.js");
  const { db, std } = hotel(2);
  const dlx = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Deluxe', 15000, 2, 1)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(dlx);
  const rows = () => db.prepare("SELECT * FROM channel_outbox WHERE kind = 'rates' ORDER BY id").all();
  // nothing is queued while no channel endpoint is configured
  const ctx = { db, user: { id: 1, role: "owner" }, body: {}, query: {}, headers: {} };
  dispatch({ ...ctx, body: { room_type_ids: [std], from: "2030-03-04", to: "2030-03-10", rate: 12000 } }, "POST", "/api/rates/bulk");
  assert.equal(rows().length, 0);
  setSetting(db, "channel_webhook_url", "https://cm.example.test/hook"); setSetting(db, "channel_inbound_secret", "chan_secret");
  dispatch({ ...ctx, body: { room_type_ids: [std], from: "2030-03-06", to: "2030-03-06", stop_sell: true } }, "POST", "/api/rates/bulk");
  assert.equal(rows().length, 1, "a rate or restriction change queues a push");
  dispatch({ ...ctx, body: { room_type_id: dlx, start_date: "2030-03-04", end_date: "2030-03-04", min_los: 2 } }, "POST", "/api/restrictions");
  assert.equal(rows().length, 1, "queued pushes are coalesced into the latest full snapshot");
  dispatch({ ...ctx, query: {} }, "GET", "/api/rate-rules"); assert.equal(rows().length, 1, "reads queue nothing");
  const snap = JSON.parse(rows()[0].payload);
  assert.equal(snap.currency, "USD"); assert.ok(snap.from && snap.to);
  const s = snap.room_types.find((t) => t.room_type_id === std), d = snap.room_types.find((t) => t.room_type_id === dlx);
  const day = (t, date) => t.nights.find((n) => n.date === date);
  assert.deepEqual([day(s, "2030-03-04").rate, day(s, "2030-03-06").stop_sell, day(s, "2030-03-07").stop_sell, day(s, "2030-03-04").available], [12000, true, false, 2]);
  assert.deepEqual([day(d, "2030-03-04").min_los, day(d, "2030-03-05").min_los, day(d, "2030-03-04").rate], [2, null, 15000]);
  assert.deepEqual(Object.keys(day(s, "2030-03-04")).sort(), ["available", "cta", "ctd", "date", "max_los", "min_los", "rate", "stop_sell"]);
  assert.equal(s.included_adults, 0); assert.ok("extra_adult_rate" in s);
  // delivery is signed like the availability feed
  const sentBodies = [];
  const out = await ch.flushOutbox(db, async (url, init) => { sentBodies.push({ url, init }); return { ok: true, status: 200 }; });
  assert.equal(out.sent, 1); const b = JSON.parse(sentBodies[0].init.body); assert.equal(b.kind, "rates"); assert.equal(sentBodies[0].init.headers["x-signature"], createHmac("sha256", "chan_secret").update(sentBodies[0].init.body).digest("hex"));
  // a sent snapshot is not recalled; the next change queues a fresh one
  pr.addLosTier(db, OWNER, { min_nights: 3, pct_bp: 500 }); assert.equal(rows().filter((r) => r.status === "queued").length, 0, "calling the function directly queues nothing; only routes do");
  dispatch({ ...ctx, body: { min_nights: 4, pct_bp: 500 } }, "POST", "/api/los-tiers"); assert.equal(rows().filter((r) => r.status === "queued").length, 1);
});

test("booking engine (#33): online extras, deposit payment link on confirmation (a gateway failure never loses the booking), embeddable widget only for listed origins", async () => {
  const pk = await import("../src/packages.js");
  const { dispatch } = await import("../src/api.js");
  const { db, std } = hotel(6);
  setSetting(db, "online_booking_enabled", "1"); setSetting(db, "online_hold_minutes", "0"); setSetting(db, "public_base_url", "https://hotel.example.test");
  const bk = pk.createPackage(db, OWNER, { code: "BKFST", name: "Breakfast", dept: "restaurant", price: 800, per: "person_night", online: true });
  const spa = pk.createPackage(db, OWNER, { code: "SPA", name: "Spa credit", dept: "other", price: 5000, per: "stay" });
  const av = publicAvailability(db, { from: "2030-03-10", to: "2030-03-12", adults: 2 });
  assert.deepEqual(av.extras.map((x) => [x.id, x.name, x.price, x.per]), [[bk.id, "Breakfast", 800, "person_night"]], "only packages marked for online sale are offered");
  const base = { room_type_id: std, check_in: "2030-03-10", check_out: "2030-03-12", adults: 2, guest_name: "Online Guest", email: "og@example.test", accept_terms: true };
  assert.equal((await publicBook(db, { ...base, extras: [spa.id] }, "1.1.1.1").catch((e) => e.code)), "bad_request", "a package not offered online cannot be added");
  const ok = await publicBook(db, { ...base, extras: [bk.id], guest_name: "Online Guest 2", email: "og2@example.test" }, "1.1.1.2");
  assert.equal(ok.confirmed, true);
  assert.deepEqual(db.prepare("SELECT code, mode FROM reservation_packages WHERE reservation_id = (SELECT id FROM reservations WHERE code = ?)").all(ok.code).map((x) => ({ ...x })), [{ code: "BKFST", mode: "extra" }]);
  assert.equal(ok.payment, undefined, "no deposit configured: no payment link");
  // deposit: with Stripe configured the confirmation carries a payment link for the deposit
  setSetting(db, "default_policy", JSON.stringify({ deposit_bp: 5000, deposit_due_hours: 24 }));
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  try {
    const stub = async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: "cs_pub_1", url: "https://checkout.stripe.com/c/pay/cs_pub_1" }) });
    const paid = await publicBook(db, { ...base, guest_name: "Deposit Guest", email: "dg@example.test" }, "1.1.1.3", { fetchImpl: stub });
    assert.equal(paid.payment.url, "https://checkout.stripe.com/c/pay/cs_pub_1"); assert.equal(paid.payment.amount, 10000, "half of two nights at 100.00");
    const failing = async () => ({ ok: false, status: 402, text: async () => JSON.stringify({ error: { message: "Your card was declined" } }) });
    const nopay = await publicBook(db, { ...base, guest_name: "Deposit Guest 2", email: "dg2@example.test" }, "1.1.1.4", { fetchImpl: failing });
    assert.equal(nopay.confirmed, true); assert.equal(nopay.payment, undefined); assert.match(nopay.payment_error, /could not be created/i);
    assert.doesNotMatch(JSON.stringify(nopay), /declined|sk_test/, "gateway details are not shown to the guest");
    assert.ok(db.prepare("SELECT 1 FROM reservations WHERE code = ?").get(nopay.code), "the booking stands");
  } finally { delete process.env.STRIPE_SECRET_KEY; }
  // widget: embedding is refused unless the hotel lists the site; only book.html, only https origins, never wildcards
  const ctx = { db, user: OWNER, body: {}, query: {}, headers: {} };
  for (const bad of ["*", "http://site.test", "https://site.test/path", "https://a.test https://b.test https://c.test https://d.test https://e.test https://f.test", "javascript:alert(1)"]) {
    assert.throws(() => dispatch({ ...ctx, body: { embed_origins: bad } }, "PUT", "/api/settings"), { code: "bad_request" }, bad);
  }
  const server = createServer(createApp(db)).listen(0); const bp = server.address().port;
  const head = (path) => new Promise((ok2) => httpRequest({ port: bp, host: "127.0.0.1", path, method: "GET" }, (res) => { res.resume(); ok2(res.headers); }).end());
  try {
    let h1 = await head("/book.html"); assert.match(h1["content-security-policy"], /frame-ancestors 'none'/); assert.equal(h1["x-frame-options"], "DENY");
    dispatch({ ...ctx, body: { embed_origins: "https://www.hotelsite.test, https://partner.test:8443" } }, "PUT", "/api/settings");
    h1 = await head("/book.html"); assert.match(h1["content-security-policy"], /frame-ancestors https:\/\/www\.hotelsite\.test https:\/\/partner\.test:8443/); assert.equal(h1["x-frame-options"], undefined);
    const idx = await head("/index.html"); assert.match(idx["content-security-policy"], /frame-ancestors 'none'/); assert.equal(idx["x-frame-options"], "DENY", "the staff app can never be framed");
    const chk = await head("/checkin.html"); assert.equal(chk["x-frame-options"], "DENY", "other guest pages stay unframeable");
  } finally { server.close(); }
});
