// Booking engine (#33): multi-room bookings, language and currency, metasearch feed.
import test from "node:test";
import assert from "node:assert/strict";
import { openDb, setSetting } from "../src/db.js";
import { createBooking, cancelBooking } from "../src/booking.js";
import { confirmHold, expireHolds, getReservation, roomTypeAvailability } from "../src/stays.js";
import { hotel } from "../test-support/hotel.js";
import { publicAvailability, publicBook, publicConfirm, publicQuote } from "../src/public.js";

const D = "2030-03-04", OWNER = { id: 1, role: "owner" };
const base = { guest_name: "Asha Rao", email: "asha@example.com", check_in: "2030-03-10", check_out: "2030-03-12" };

test("multi-room booking: rooms of different types share a reference and a hold, and appear linked", () => {
  const { db, s, d } = hotel();
  const b = createBooking(db, OWNER, { ...base, hold_minutes: 15, rooms: [{ room_type_id: s }, { room_type_id: d, adults: 2 }, { room_type_id: s }] });
  assert.match(b.booking_ref, /^B\d{6}$/);
  assert.equal(b.reservations.length, 3);
  const rows = db.prepare("SELECT * FROM reservations WHERE booking_ref = ?").all(b.booking_ref);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((r) => r.guest_id)).size, 1, "one guest profile for the whole booking");
  assert.equal(new Set(rows.map((r) => r.hold_expires_at)).size, 1, "one hold timer");
  assert.equal(getReservation(db, b.reservations[0].id).linked.length, 2);
  assert.equal(roomTypeAvailability(db, s, base.check_in, base.check_out).min_available, 1);
});

test("multi-room booking is all or nothing: one full room type refuses the whole booking and nothing is left behind", () => {
  const { db, s, d } = hotel({ std: 2, dlx: 1 });
  const before = db.prepare("SELECT COUNT(*) c FROM reservations").get().c, guests = db.prepare("SELECT COUNT(*) c FROM guests").get().c;
  assert.throws(() => createBooking(db, OWNER, { ...base, rooms: [{ room_type_id: s }, { room_type_id: d }, { room_type_id: d }] }), { code: "no_availability" });
  assert.throws(() => createBooking(db, OWNER, { ...base, rooms: [{ room_type_id: s }, { room_type_id: s }, { room_type_id: s }] }), { code: "no_availability" });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations").get().c, before);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM guests").get().c, guests, "no guest profile either");
  assert.throws(() => createBooking(db, OWNER, { ...base, rooms: [] }), /between 1 and 4/);
  assert.throws(() => createBooking(db, OWNER, { ...base, rooms: Array(5).fill({ room_type_id: s }) }), /between 1 and 4/);
});

test("confirming one room of a held booking confirms them all; an expired hold releases them all", () => {
  const { db, s } = hotel();
  const b = createBooking(db, OWNER, { ...base, hold_minutes: 15, rooms: [{ room_type_id: s }, { room_type_id: s }] });
  confirmHold(db, null, b.reservations[1].id);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE booking_ref = ? AND hold_expires_at IS NULL").get(b.booking_ref).c, 2);
  const c = hotel({ std: 4 });
  const e = createBooking(c.db, OWNER, { ...base, hold_minutes: 15, rooms: [{ room_type_id: c.s }, { room_type_id: c.s }] });
  c.db.prepare("UPDATE reservations SET hold_expires_at = '2000-01-01T00:00:00.000Z' WHERE booking_ref = ?").run(e.booking_ref);
  assert.equal(expireHolds(c.db), 2);
  assert.equal(c.db.prepare("SELECT COUNT(*) c FROM reservations WHERE booking_ref = ? AND status = 'cancelled'").get(e.booking_ref).c, 2);
  assert.equal(roomTypeAvailability(c.db, c.s, base.check_in, base.check_out).min_available, 4);
});

test("cancel a whole booking, or one room of it, each by its own terms", () => {
  const { db, s } = hotel();
  const b = createBooking(db, OWNER, { ...base, rooms: [{ room_type_id: s }, { room_type_id: s }, { room_type_id: s }] });
  cancelBooking(db, OWNER, b.booking_ref, { ids: [b.reservations[0].id], reason: "one fewer" });
  const st = () => db.prepare("SELECT status FROM reservations WHERE booking_ref = ? ORDER BY id").all(b.booking_ref).map((r) => r.status);
  assert.deepEqual(st(), ["cancelled", "reserved", "reserved"]);
  assert.throws(() => cancelBooking(db, OWNER, b.booking_ref, { ids: [999999] }), /Choose rooms/);
  cancelBooking(db, OWNER, b.booking_ref, { reason: "all off" });
  assert.deepEqual(st(), ["cancelled", "cancelled", "cancelled"]);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'booking.cancel'").get().c, 2);
});

test("public page: guest books two rooms, confirms once, both are firm", async () => {
  const { db, s, d } = hotel();
  const out = await publicBook(db, { ...base, accept_terms: true, rooms: [{ room_type_id: s, adults: 2 }, { room_type_id: d, adults: 1 }] }, "1.1.1.1");
  assert.equal(out.confirmed, false); assert.equal(out.rooms.length, 2); assert.ok(out.booking_ref);
  const done = await publicConfirm(db, out.checkin_token, "1.1.1.1");
  assert.equal(done.confirmed, true); assert.equal(done.rooms.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE booking_ref = ? AND hold_expires_at IS NULL AND status = 'reserved'").get(out.booking_ref).c, 2);
  // a single-room booking still works the old way
  const one = await publicBook(db, { ...base, guest_name: "Solo Guest", email: "solo@example.com", accept_terms: true, room_type_id: s }, "1.1.1.2");
  assert.equal(one.booking_ref ?? null, null);
  const av = publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" });
  assert.ok(av.options.every((o) => o.available >= 1 && o.available <= 4), "options say how many rooms are left (at most 4)");
});

test("public multi-room: more than 4 rooms or a full type is refused without holding anything", async () => {
  const { db, s } = hotel({ std: 2 });
  await assert.rejects(publicBook(db, { ...base, accept_terms: true, rooms: Array(5).fill({ room_type_id: s }) }, "2.2.2.2"), /between 1 and 4/);
  await assert.rejects(publicBook(db, { ...base, accept_terms: true, rooms: Array(3).fill({ room_type_id: s }) }, "2.2.2.3"), { code: "no_availability" });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations").get().c, 0);
});

import { createPackage } from "../src/packages.js";
import { parseCurrencyRates } from "../src/public.js";

test("quote: extras are priced into the total and the deposit, decided by the server", async () => {
  const { db, s } = hotel();
  const bk = createPackage(db, OWNER, { code: "BK", name: "Breakfast", dept: "restaurant", price: 800, per: "person_night", online: true });
  const spa = createPackage(db, OWNER, { code: "SPA", name: "Spa", dept: "other", price: 5000, per: "stay", online: true });
  setSetting(db, "default_policy", JSON.stringify({ deposit_bp: 5000, deposit_due_hours: 24 }));
  const q = publicQuote(db, { from: "2030-03-10", to: "2030-03-12", rooms: `${s}:2:0,${s}:1:0`, extras: `${bk.id},${spa.id}` });
  // room 1: 2 nights x 100.00 = 20000; breakfast 2 adults x 2 nights x 8.00 = 3200; spa once = 5000. room 2: 20000 + 1x2x800 = 1600, no second spa
  assert.equal(q.rooms[0].room_total, 20000); assert.equal(q.rooms[0].extras_total, 3200 + 5000);
  assert.equal(q.rooms[1].extras_total, 1600, "a once-per-stay extra is charged once for the whole booking");
  assert.equal(q.total, 20000 * 2 + 3200 + 5000 + 1600);
  assert.equal(q.deposit_due, Math.round((28200) / 2) + Math.round(21600 / 2), "deposit is a share of rooms AND extras");
  assert.throws(() => publicQuote(db, { from: "2030-03-10", to: "2030-03-12", rooms: `${s}:2:0`, extras: "999" }), /extras/);
  assert.throws(() => publicQuote(db, { from: "2030-03-10", to: "2030-03-12", rooms: `${s}:2:0,${s}:2:0,${s}:2:0,${s}:2:0` }), { code: "no_availability" });
  // the real booking agrees with the quote
  const out = await publicBook(db, { ...base, accept_terms: true, rooms: [{ room_type_id: s, adults: 2 }, { room_type_id: s, adults: 1 }], extras: [bk.id, spa.id] }, "3.3.3.3");
  const confirmed = await publicConfirm(db, out.checkin_token, "3.3.3.3");
  assert.equal(confirmed.confirmed, true);
  const dep = db.prepare("SELECT code, booking_ref FROM reservations WHERE booking_ref = ? ORDER BY id").all(out.booking_ref);
  assert.equal(dep.length, 2);
});

test("deposit link goes into the confirmation message only when a deposit is due and the gateway made a link", async () => {
  const { db, s } = hotel();
  setSetting(db, "messages_enabled", "1"); setSetting(db, "public_base_url", "https://hotel.example");
  const stub = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" }) });
  // no deposit due, gateway configured: no link
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  try {
    setSetting(db, "online_hold_minutes", "0");
    const a = await publicBook(db, { ...base, accept_terms: true, room_type_id: s }, "4.4.4.4", { fetchImpl: stub });
    assert.equal(a.payment, undefined);
    assert.doesNotMatch(db.prepare("SELECT body FROM messages WHERE template = 'booking_confirmation' ORDER BY id DESC").get().body, /checkout\.stripe/);
    // deposit due + gateway: link in the message
    setSetting(db, "default_policy", JSON.stringify({ deposit_bp: 5000, deposit_due_hours: 24 }));
    const b = await publicBook(db, { ...base, guest_name: "Deposit Guest", email: "dep@example.com", accept_terms: true, room_type_id: s }, "4.4.4.5", { fetchImpl: stub });
    assert.equal(b.payment.amount, 10000);
    assert.match(db.prepare("SELECT body FROM messages WHERE reservation_id = (SELECT id FROM reservations WHERE code = ?) AND template = 'booking_confirmation'").get(b.code).body, /deposit of .* is due.*https:\/\/checkout\.stripe\.com\/c\/pay\/cs_1/s);
  } finally { delete process.env.STRIPE_SECRET_KEY; }
  // deposit due but no gateway: no link, no promise of one
  const c = await publicBook(db, { ...base, guest_name: "No Gateway", email: "ng@example.com", accept_terms: true, room_type_id: s }, "4.4.4.6");
  assert.equal(c.payment, undefined);
  assert.doesNotMatch(db.prepare("SELECT body FROM messages WHERE reservation_id = (SELECT id FROM reservations WHERE code = ?) AND template = 'booking_confirmation'").get(c.code).body, /Pay it by card/);
});

test("display currencies: owner-entered rates only, validated, never charged", () => {
  assert.deepEqual(parseCurrencyRates("USD 0.012\neur 0.011").map((x) => [x.code, x.rate_e8]), [["USD", 1200000], ["EUR", 1100000]]);
  assert.throws(() => parseCurrencyRates("USD abc"), /Not understood/);
  assert.throws(() => parseCurrencyRates("USD 0"), /above zero/);
  assert.throws(() => parseCurrencyRates("USD 1\nUSD 2"), /twice/);
  const { db } = hotel();
  setSetting(db, "display_currency_rates", "USD 0.012"); setSetting(db, "display_currency_rates_at", "2030-03-01");
  const av = publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" });
  assert.deepEqual(av.display_currencies, [{ code: "USD", rate_e8: 1200000 }]);
  assert.equal(av.display_currencies_as_of, "2030-03-01"); assert.equal(av.charged_in, av.currency);
});

import { disableMetasearch, metasearchFeed, rotateMetasearchToken } from "../src/metasearch.js";
import { addRestriction } from "../src/pricing.js";

test("metasearch feed: needs its own token, carries rates and restrictions, JSON and XML agree, says it is untested", () => {
  const { db, s } = hotel();
  assert.throws(() => metasearchFeed(db, "", {}), { code: "not_found" }, "no token set: closed");
  const { token } = rotateMetasearchToken(db, OWNER);
  assert.throws(() => metasearchFeed(db, "wrong", {}), { code: "not_found" });
  addRestriction(db, OWNER, { room_type_id: s, start_date: "2030-03-06", end_date: "2030-03-07", min_los: 2, stop_sell: true });
  const j = metasearchFeed(db, token, { from: "2030-03-04", days: 5 });
  assert.match(j.notice, /Not tested against Google/);
  const std = j.room_types.find((t) => t.name === "Standard");
  assert.equal(std.nights.length, 5);
  assert.equal(std.nights[0].price, 10000); assert.equal(std.nights[0].available, 3);
  const closed = std.nights.find((n) => n.date === "2030-03-06");
  assert.equal(closed.stop_sell, true); assert.equal(closed.min_los, 2);
  const x = metasearchFeed(db, token, { from: "2030-03-04", days: 5, format: "xml" }).__xml;
  assert.match(x, /^<\?xml/); assert.match(x, /Not tested against Google/);
  assert.equal((x.match(/<night /g) ?? []).length, 10, "5 nights x 2 room types");
  assert.match(x, /date="2030-03-06" price="10000" available="3" min_los="2"[^>]*stop_sell="true"/);
  assert.throws(() => metasearchFeed(db, token, { days: 999 }), /days/);
  // rotating kills the old token; disabling closes the feed
  const t2 = rotateMetasearchToken(db, OWNER).token;
  assert.throws(() => metasearchFeed(db, token, {}), { code: "not_found" }); assert.ok(metasearchFeed(db, t2, {}));
  disableMetasearch(db, OWNER); assert.throws(() => metasearchFeed(db, t2, {}), { code: "not_found" });
  // a booking reduces availability in the feed
  const { token: t3 } = rotateMetasearchToken(db, OWNER);
  createBooking(db, OWNER, { ...base, check_in: "2030-03-04", check_out: "2030-03-05", rooms: [{ room_type_id: s }] });
  assert.equal(metasearchFeed(db, t3, { from: "2030-03-04", days: 1 }).room_types.find((t) => t.name === "Standard").nights[0].available, 2);
});
