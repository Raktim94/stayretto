// #26 contract rates, undo and four-eyes for bulk edits; #20 payment instalments and per-booking term overrides.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openDb, setSetting } from "../src/db.js";
import { createUser } from "../src/auth.js";
import { createApp } from "../src/server.js";
import { hotel } from "../test-support/hotel.js";
import { createAccount } from "../src/finance.js";
import { addAccountRate, bulkEdit, quote, undoBulkEdit, listBulkEdits, addRestriction } from "../src/pricing.js";
import { createReservation, modifyReservation, getReservation } from "../src/stays.js";
import { postPayment } from "../src/billing.js";
import { setSchedule, scheduleStatus, scheduleTick, overrideTerms, bookingTerms } from "../src/schedule.js";
import { dashboard } from "../src/dashboard.js";
import { listMessages } from "../src/messages.js";
import { addPromo } from "../src/pricing.js";

const OWNER = { id: 1, role: "owner" };
const code = (fn) => { try { fn(); } catch (e) { return e.code ?? e.message; } return null; };

test("contract rates: the company's negotiated rate prices those nights, beats length-of-stay tiers, keeps extra-person charges, refuses promo stacking", () => {
  const { db, s } = hotel({ std: 3 });
  const acme = createAccount(db, OWNER, { name: "Acme Ltd", type: "corporate" });
  assert.equal(code(() => addAccountRate(db, OWNER, { account_id: 999, room_type_id: s, start_date: "2030-03-10", end_date: "2030-03-20", amount: 7000 })), "not_found");
  addAccountRate(db, OWNER, { account_id: acme, room_type_id: s, start_date: "2030-03-10", end_date: "2030-03-20", amount: 7000 });
  addAccountRate(db, OWNER, { account_id: acme, room_type_id: s, start_date: "2030-03-15", end_date: "2030-03-16", amount: 6500, note: "event weekend" });
  db.prepare("INSERT INTO los_tiers (room_type_id, min_nights, pct_bp) VALUES (NULL, 2, 2000)").run(); // 20% off for 2+ nights
  const rates = (acct) => quote(db, s, null, "2030-03-14", "2030-03-17", { adults: 1, children: 0, account_id: acct }).map((n) => n.rate);
  assert.deepEqual(rates(acme), [7000, 6500, 6500], "contract rate, the later-created narrower rate wins on 15-16");
  assert.deepEqual(rates(null), [8000, 8000, 8000], "everyone else: list 100.00 less the 20% stay tier");
  assert.deepEqual(quote(db, s, null, "2030-03-21", "2030-03-22", { account_id: acme }).map((n) => n.rate), [10000], "outside the contract dates: list rate");
  // a booking for the account uses it, and changing the dates re-quotes new nights at the contract rate
  const r = createReservation(db, OWNER, { room_type_id: s, guest_name: "Acme Traveller", account_id: acme, check_in: "2030-03-10", check_out: "2030-03-12" });
  assert.deepEqual(db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? ORDER BY date").all(r.id).map((x) => x.rate), [7000, 7000]);
  modifyReservation(db, OWNER, r.id, { check_out: "2030-03-13" });
  assert.deepEqual(db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? ORDER BY date").all(r.id).map((x) => x.rate), [7000, 7000, 7000]);
  assert.throws(() => createReservation(db, OWNER, { room_type_id: s, guest_name: "Promo Try", account_id: acme, promo_code: "P10", check_in: "2030-03-10", check_out: "2030-03-11" }), /promo|Promo/);
  void addPromo;
  // extra-person charge still applies on top
  db.prepare("UPDATE room_types SET included_adults = 1, extra_adult_rate = 1500 WHERE id = ?").run(s);
  assert.deepEqual(quote(db, s, null, "2030-03-10", "2030-03-11", { adults: 2, children: 0, account_id: acme }).map((n) => n.rate), [8500]);
  // removing the rate stops it
  const id = db.prepare("SELECT id FROM account_rates WHERE amount = 7000").get().id;
  db.prepare("UPDATE account_rates SET active = 0 WHERE id = ?").run(id);
  assert.notEqual(quote(db, s, null, "2030-03-10", "2030-03-11", { account_id: acme })[0].rate, 7000);
});

test("bulk edit undo: restores exactly what was there, newest first, and says so in the audit log", () => {
  const { db, s, d } = hotel({ std: 3 });
  addRestriction(db, OWNER, { room_type_id: s, start_date: "2030-04-01", end_date: "2030-04-10", min_los: 2 });
  const snap = () => JSON.stringify({ rr: db.prepare("SELECT room_type_id, rate_plan_id, start_date, end_date, dow_mask, amount FROM rate_rules ORDER BY id").all(), rs: db.prepare("SELECT room_type_id, rate_plan_id, start_date, end_date, dow_mask, min_los, max_los, cta, ctd, stop_sell FROM restrictions ORDER BY start_date, id").all() });
  const before = snap();
  bulkEdit(db, OWNER, { room_type_ids: [s, d], from: "2030-04-03", to: "2030-04-06", rate: 12000, stop_sell: true });
  const mid = snap(); assert.notEqual(mid, before);
  bulkEdit(db, OWNER, { room_type_ids: [s], from: "2030-04-02", to: "2030-04-08", clear: true });   // clears and splits the 04-01..04-10 restriction
  assert.notEqual(snap(), mid);
  assert.equal(listBulkEdits(db).length, 2);
  assert.match(undoBulkEdit(db, OWNER).summary, /2030-04-02 to 2030-04-08.*clear/);
  assert.equal(snap(), mid, "the clear is reversed: the split pieces are gone and the original row is back");
  undoBulkEdit(db, OWNER);
  assert.equal(snap(), before, "the first edit is reversed too");
  assert.equal(code(() => undoBulkEdit(db, OWNER)), "conflict", "nothing left to undo");
  assert.equal(listBulkEdits(db).every((e) => e.undone_at), true);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'rates.undo'").get().c, 2);
  // the price is back as well
  assert.equal(quote(db, s, null, "2030-04-04", "2030-04-05")[0].rate, 10000);
});

test("four-eyes for bulk edits (HTTP): when switched on, a person who cannot approve sends a request; a manager approves and it happens once", async () => {
  const { db, s } = hotel();
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  const roleId = Number(db.prepare("INSERT INTO roles (name, base_role, permissions, created_at) VALUES ('Rate clerk', 'front_desk', ?, ?)").run(JSON.stringify(["stays", "setup", "rooms.read", "stays.read"]), new Date().toISOString()).lastInsertRowid);
  createUser(db, { username: "clerk", name: "Clerk", role: "front_desk", password: "correct-horse-2" });
  db.prepare("UPDATE users SET role_id = ? WHERE username = 'clerk'").run(roleId);
  const server = createServer(createApp(db)).listen(0), base = `http://127.0.0.1:${server.address().port}`;
  try {
    const call = async (path, { method = "GET", body, cookie } = {}) => { const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) } }); return { res: r, json: await r.json().catch(() => null) }; };
    const login = async (u, p) => (await call("/api/login", { method: "POST", body: { username: u, password: p } })).res.headers.get("set-cookie").split(";")[0];
    const boss = await login("boss", "correct-horse-1"), clerk = await login("clerk", "correct-horse-2");
    const edit = { room_type_ids: [s], from: "2030-05-01", to: "2030-05-03", rate: 15000 };
    assert.equal((await call("/api/rates/bulk", { method: "POST", cookie: clerk, body: edit })).res.status, 200, "off by default: the clerk's edit is applied");
    await call("/api/rates/undo", { method: "POST", cookie: clerk });
    await call("/api/settings", { method: "PUT", cookie: boss, body: { require_approval_bulk_edit: "1" } });
    const sent = await call("/api/rates/bulk", { method: "POST", cookie: clerk, body: edit });
    assert.equal(sent.res.status, 202); assert.equal(sent.json.code, "approval_required");
    assert.equal(quote(db, s, null, "2030-05-01", "2030-05-02")[0].rate, 10000, "nothing changed yet");
    assert.equal((await call("/api/rates/bulk", { method: "POST", cookie: boss, body: edit })).res.status, 200, "a manager is not asked");
    await call("/api/rates/undo", { method: "POST", cookie: boss });
    const pending = (await call("/api/approvals", { cookie: boss })).json;
    const item = (pending.items ?? pending).find((a) => a.kind === "rates.bulk");
    assert.ok(item, JSON.stringify(pending).slice(0, 200));
    const ok = await call(`/api/approvals/${item.id}/approve`, { method: "POST", cookie: boss, body: {} });
    assert.equal(ok.res.status, 200, JSON.stringify(ok.json));
    assert.equal(quote(db, s, null, "2030-05-01", "2030-05-02")[0].rate, 15000, "applied after approval");
    assert.equal((await call(`/api/approvals/${item.id}/approve`, { method: "POST", cookie: boss, body: {} })).res.status >= 400, true, "not twice");
  } finally { server.close(); }
});

test("payment schedule on an ordinary booking: instalments settle in order from the bill, reminders once, overdue shows on the dashboard", () => {
  const { db, s } = hotel(); setSetting(db, "messages_enabled", "1");
  const r = createReservation(db, OWNER, { room_type_id: s, guest_name: "Schedule Guest", email: "sg@example.com", check_in: "2030-03-20", check_out: "2030-03-22" }); // 2 x 100.00 = 20000
  assert.throws(() => setSchedule(db, OWNER, r.id, { schedule: [{ due_date: "2030-03-10", amount: 25000 }] }), /more than the stay/);
  assert.throws(() => setSchedule(db, OWNER, r.id, { schedule: [{ due_date: "2030-04-10", amount: 100 }] }), /after the guest has left/);
  const st = setSchedule(db, OWNER, r.id, { schedule: [{ label: "Balance", due_date: "2030-03-12", amount: 12000 }, { label: "Deposit", due_date: "2030-03-06", amount: 8000 }] });
  assert.deepEqual(st.instalments.map((x) => [x.label, x.state]), [["Deposit", "upcoming"], ["Balance", "upcoming"]]);
  assert.equal(scheduleTick(db, "2030-03-02").reminded, 0, "more than 3 days before the first due date");
  assert.equal(scheduleTick(db, "2030-03-04").reminded, 1, "inside the 3-day window of the deposit (due 03-06)");
  assert.equal(scheduleTick(db, "2030-03-04").reminded, 0, "once, not every minute");
  const folio = r.folio_id; postPayment(db, OWNER, { folio_id: folio, method: "cash", amount: 5000 });
  assert.deepEqual(scheduleStatus(db, getReservation(db, r.id), "2030-03-04").instalments.map((x) => [x.paid, x.outstanding]), [[5000, 3000], [0, 12000]]);
  setSetting(db, "business_date", "2030-03-08");
  assert.equal(scheduleTick(db).reminded, 1, "an overdue notice for the deposit; the balance (due 03-12) is outside its window");
  assert.match(dashboard(db, OWNER).alerts.map((a) => a.text).join(" "), /1 booking has a payment instalment overdue/);
  assert.ok(listMessages(db).some((m) => m.template === "payment_overdue" && /3000|30\.00/.test(m.body)));
  postPayment(db, OWNER, { folio_id: folio, method: "cash", amount: 3000 });
  assert.doesNotMatch(dashboard(db, OWNER).alerts.map((a) => a.text).join(" "), /instalment overdue/);
});

test("per-booking terms override: reason required, logged append-only with before and after, audited; the other bookings keep theirs", () => {
  const { db, s } = hotel();
  setSetting(db, "default_policy", JSON.stringify({ cancel_free_hours: 48, cancel_fee_kind: "first_night", deposit_bp: 0, deposit_due_hours: 24 }));
  const a = createReservation(db, OWNER, { room_type_id: s, guest_name: "Terms A", check_in: "2030-03-20", check_out: "2030-03-22" });
  const b = createReservation(db, OWNER, { room_type_id: s, guest_name: "Terms B", check_in: "2030-03-20", check_out: "2030-03-22" });
  assert.equal(bookingTerms(db, a.id).terms.cancel_free_hours, 48); assert.deepEqual(bookingTerms(db, a.id).log, []);
  assert.throws(() => overrideTerms(db, OWNER, a.id, { cancel_free_hours: 0 }, ""), /reason is required/);
  assert.equal(code(() => overrideTerms(db, OWNER, a.id, { cancel_free_hours: 48 }, "no change")), "conflict");
  assert.throws(() => overrideTerms(db, OWNER, a.id, { cancel_fee_kind: "bogus" }, "bad kind"), /cancel_fee_kind/);
  const out = overrideTerms(db, OWNER, a.id, { cancel_free_hours: 0, cancel_fee_kind: "none", deposit_bp: 2500 }, "VIP: free cancellation, 25% deposit");
  assert.deepEqual([out.terms.cancel_free_hours, out.terms.cancel_fee_kind, out.terms.deposit_bp], [0, "none", 2500]); assert.match(out.text, /25% is due/);
  assert.equal(out.log.length, 1); assert.deepEqual([out.log[0].kind, out.log[0].from.cancel_free_hours, out.log[0].to.cancel_free_hours, out.log[0].reason], ["override", 48, 0, "VIP: free cancellation, 25% deposit"]);
  assert.equal(bookingTerms(db, b.id).terms.cancel_free_hours, 48, "the other booking is untouched");
  assert.throws(() => db.prepare("UPDATE booking_terms_log SET reason = 'x'").run(), /append-only/); assert.throws(() => db.prepare("DELETE FROM booking_terms_log").run(), /append-only/);
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'booking.terms_override'").get().c === 1);
  db.prepare("UPDATE reservations SET status = 'checked_in' WHERE id = ?").run(a.id);
  assert.equal(code(() => overrideTerms(db, OWNER, a.id, { deposit_bp: 0 }, "too late")), "conflict", "not after arrival");
});
