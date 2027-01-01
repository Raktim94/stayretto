import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openDb, setSetting, businessDate } from "../src/db.js";
import { createUser } from "../src/auth.js";
import { availability, cancelReservation, checkIn, checkOut, createReservation, setOutOfOrder, setHousekeeping } from "../src/stays.js";
import { folioBalance, folioDetail, postCharge, postPayment, reverseLine, runNightAudit, closeFolioIfSettled } from "../src/billing.js";
import { addItem, billOrder, openOrder, voidItem } from "../src/restaurant.js";
import { clockIn, clockOut, createOrRecalcRun, finalizeRun } from "../src/payroll.js";
import { summary } from "../src/reports.js";
import { createApp } from "../src/server.js";

const U = { id: 1, role: "owner" };
const D = "2030-01-10";

function hotel() {
  const db = openDb(":memory:");
  setSetting(db, "business_date", D);
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Standard', 10000)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('101', ?), ('102', ?)").run(std, std);
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp) VALUES ('room', 'Low slab', 0, 7500, 500), ('room', 'High slab', 7501, NULL, 1800), ('restaurant', 'Food', 0, NULL, 500)").run();
  db.prepare("INSERT INTO menu_items (category, name, price) VALUES ('Mains', 'Curry', 1000), ('Drinks', 'Tea', 200)").run();
  return { db, std };
}
const book = (db, std, ci = D, co = "2030-01-12", extra = {}) => createReservation(db, U, { room_type_id: std, guest_name: "Anita Rao", check_in: ci, check_out: co, ...extra });
const roomId = (db, n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(n).id;
const rejects = (fn, code) => assert.throws(fn, (e) => (code ? e.code === code : true));

test("cannot sell the last room twice (overbooking prevention)", () => {
  const { db, std } = hotel();
  book(db, std); book(db, std);
  rejects(() => book(db, std), "no_availability");
  // a non-overlapping stay is still fine, and the check-out day is free for the next guest
  book(db, std, "2030-01-12", "2030-01-13");
  assert.equal(availability(db, D, "2030-01-12")[0].min_available, 0);
});

test("out-of-order rooms reduce availability and cannot be set while occupied", () => {
  const { db, std } = hotel();
  setOutOfOrder(db, U, roomId(db, "102"), { from: D, to: "2030-01-20", reason: "AC repair" });
  book(db, std);
  rejects(() => book(db, std), "no_availability");
  const { id } = book(db, std, "2030-01-20", "2030-01-21");
  assert.ok(id);
  checkIn(db, U, 1, roomId(db, "101"));
  rejects(() => setOutOfOrder(db, U, roomId(db, "101"), { from: D }), "conflict");
});

test("check-in rules: dirty room, wrong day, occupied room", () => {
  const { db, std } = hotel();
  const a = book(db, std), b = book(db, std), later = book(db, std, "2030-01-15", "2030-01-16");
  rejects(() => checkIn(db, U, later.id, roomId(db, "101")), "too_early");
  setHousekeeping(db, U, roomId(db, "101"), "dirty");
  rejects(() => checkIn(db, U, a.id, roomId(db, "101")), "room_not_ready");
  setHousekeeping(db, U, roomId(db, "101"), "clean");
  checkIn(db, U, a.id, roomId(db, "101"));
  rejects(() => checkIn(db, U, b.id, roomId(db, "101")), "conflict");
});

test("tax slabs pick the rate from the per-night price; lines are immutable; reversal nets to zero", () => {
  const { db, std } = hotel();
  const r = book(db, std);
  const low = postCharge(db, U, { folio_id: r.folio_id, dept: "room", description: "Low", unit_amount: 7500 });
  const high = postCharge(db, U, { folio_id: r.folio_id, dept: "room", description: "High", unit_amount: 7501 });
  const lines = folioDetail(db, r.folio_id).lines;
  assert.equal(lines[0].tax, 375); // 5% of 7500
  assert.equal(lines[1].tax, 1350); // 18% of 7501 = 1350.18 -> 1350
  assert.throws(() => db.prepare("UPDATE folio_lines SET amount = 1 WHERE id = ?").run(low), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM folio_lines WHERE id = ?").run(low), /immutable/);
  reverseLine(db, U, low, "posted by mistake"); reverseLine(db, U, high, "posted by mistake");
  assert.equal(folioBalance(db, r.folio_id), 0);
  rejects(() => reverseLine(db, U, low, "again"), "conflict");
  rejects(() => reverseLine(db, U, low, "x"));
});

test("night audit posts each in-house room once, rolls the date, and checkout needs a zero balance", () => {
  const { db, std } = hotel();
  const r = book(db, std, D, "2030-01-12", { rate_per_night: 10000 });
  checkIn(db, U, r.id, roomId(db, "101"));
  let audit = runNightAudit(db, U);
  assert.equal(audit.rooms_posted, 1); assert.equal(audit.new_business_date, "2030-01-11");
  runNightAudit(db, U);
  assert.equal(businessDate(db), "2030-01-12");
  const f = folioDetail(db, r.folio_id);
  assert.equal(f.lines.length, 2); // exactly two nights, no duplicates
  assert.equal(f.balance, 2 * (10000 + 1800)); // 10000 > 7501 -> 18% slab
  rejects(() => checkOut(db, U, r.id), "balance_due");
  postPayment(db, U, { folio_id: r.folio_id, method: "card", amount: f.balance });
  const out = checkOut(db, U, r.id);
  assert.equal(out.status, "checked_out");
  assert.equal(db.prepare("SELECT hk_status FROM rooms WHERE number = '101'").get().hk_status, "dirty");
  const inv = db.prepare("SELECT invoice_no FROM folios WHERE id = ?").get(r.folio_id).invoice_no;
  assert.match(inv, /^INV-000001$/);
  rejects(() => postCharge(db, U, { folio_id: r.folio_id, dept: "x", description: "late", unit_amount: 1 }));
});

test("cancellation fee and deposit refund flow", () => {
  const { db, std } = hotel();
  const r = book(db, std, "2030-01-20", "2030-01-22");
  postPayment(db, U, { folio_id: r.folio_id, method: "upi", amount: 5000 });
  const c = cancelReservation(db, U, r.id, { fee: 2000, reason: "plans changed" });
  assert.equal(c.status, "cancelled");
  assert.equal(c.refund_due, 3000); // 5000 deposit - 2000 fee (no tax rule for 'cancellation')
  postPayment(db, U, { folio_id: r.folio_id, method: "refund", amount: -3000 });
  assert.ok(closeFolioIfSettled(db, r.folio_id));
  // the freed inventory is bookable again
  book(db, std, "2030-01-20", "2030-01-22"); book(db, std, "2030-01-20", "2030-01-22");
});

function inHouse(db, std, name = "Anita Rao") {
  const r = createReservation(db, U, { room_type_id: std, guest_name: name, check_in: D, check_out: "2030-01-12" });
  checkIn(db, U, r.id, roomId(db, "101"));
  return r;
}

test("restaurant: room charge is verified against the in-house guest, limited, and idempotent", () => {
  const { db, std } = hotel();
  const stay = inHouse(db, std);
  const o = openOrder(db, U, { covers: 2 });
  const item = addItem(db, U, o, { menu_item_id: 1, qty: 2 });
  addItem(db, U, o, { menu_item_id: 2, qty: 1 });
  voidItem(db, U, o, addItem(db, U, o, { menu_item_id: 1 }), "guest changed mind");
  rejects(() => billOrder(db, U, o, { type: "room", room_number: "102", guest_name: "Anita" }), "no_in_house_guest");
  rejects(() => billOrder(db, U, o, { type: "room", room_number: "101", guest_name: "Someone Else" }), "guest_mismatch");
  setSetting(db, "room_charge_limit", "1000");
  rejects(() => billOrder(db, U, o, { type: "room", room_number: "101", guest_name: "anita" }), "credit_limit");
  setSetting(db, "room_charge_limit", "0");
  const bill = billOrder(db, U, o, { type: "room", room_number: "101", guest_name: "anita" });
  assert.equal(bill.total, 2 * 1000 * 1.05 + 200 * 1.05); // 2310
  assert.equal(folioBalance(db, stay.folio_id), 2310);
  rejects(() => billOrder(db, U, o, { type: "room", room_number: "101", guest_name: "anita" }), "conflict");
  assert.ok(item);
});

test("restaurant: walk-in cash bill gets an invoice; night audit blocks on open orders", () => {
  const { db } = hotel();
  const o = openOrder(db, U, {});
  addItem(db, U, o, { menu_item_id: 1 });
  rejects(() => runNightAudit(db, U), "open_orders");
  const bill = billOrder(db, U, o, { type: "cash" });
  assert.equal(bill.total, 1050);
  assert.match(bill.invoice_no, /^INV-/);
  runNightAudit(db, U);
});

test("payroll: hourly overtime, overnight shift stays on its start day, components, finalize locks the run", () => {
  const { db } = hotel();
  const emp = Number(db.prepare("INSERT INTO employees (name, department, pay_type, base_amount) VALUES ('Ravi', 'Front desk', 'hourly', 1000)").run().lastInsertRowid);
  const sal = Number(db.prepare("INSERT INTO employees (name, department, pay_type, base_amount) VALUES ('Asha', 'Admin', 'monthly', 3100000)").run().lastInsertRowid);
  db.prepare("INSERT INTO pay_components (employee_id, name, type, calc, value) VALUES (?, 'Meal allowance', 'earning', 'fixed', 5000), (?, 'Provident fund', 'deduction', 'percent_of_base', 1200)").run(emp, emp);
  clockIn(db, U, emp, "2030-01-10T22:00:00Z"); clockOut(db, U, emp, "2030-01-11T08:00:00Z"); // 10h overnight -> 8 regular + 2 OT on the 10th
  clockIn(db, U, emp, "2030-01-12T09:00:00Z"); clockOut(db, U, emp, "2030-01-12T17:00:00Z"); // 8h
  rejects(() => clockOut(db, U, emp, "2030-01-12T18:00:00Z"), "conflict");
  db.prepare("INSERT INTO leaves (employee_id, date, type) VALUES (?, '2030-01-05', 'unpaid')").run(sal);
  const run = createOrRecalcRun(db, U, { period_start: "2030-01-01", period_end: "2030-01-31" });
  const ravi = run.payslips.find((p) => p.employee_id === emp), asha = run.payslips.find((p) => p.employee_id === sal);
  assert.equal(ravi.regular_hours, 16); assert.equal(ravi.overtime_hours, 2);
  assert.equal(ravi.base_pay, 16000); assert.equal(ravi.overtime_pay, 3000); // 2h * 1000 * 1.5
  assert.equal(ravi.gross, 16000 + 3000 + 5000); assert.equal(ravi.deductions, 1920); assert.equal(ravi.net, 24000 - 1920);
  assert.equal(asha.base_pay, 3100000 - 100000); // one unpaid day out of 31
  clockIn(db, U, emp, "2030-01-20T09:00:00Z");
  rejects(() => finalizeRun(db, U, run.id), "open_shifts");
  clockOut(db, U, emp, "2030-01-20T10:00:00Z");
  const done = finalizeRun(db, U, run.id);
  assert.equal(done.status, "finalized");
  assert.throws(() => db.prepare("UPDATE payslips SET net = 1 WHERE run_id = ?").run(run.id), /finalized/);
  rejects(() => createOrRecalcRun(db, U, { period_start: "2030-01-15", period_end: "2030-02-10" }), "overlap");
});

test("report: occupancy, ADR and RevPAR reconcile with posted folio lines", () => {
  const { db, std } = hotel();
  const r = book(db, std, D, "2030-01-12", { rate_per_night: 10000 });
  checkIn(db, U, r.id, roomId(db, "101"));
  runNightAudit(db, U); runNightAudit(db, U);
  const s = summary(db, D, "2030-01-11");
  assert.equal(s.room_nights_available, 4); assert.equal(s.room_nights_sold, 2);
  assert.equal(s.occupancy_pct, 50); assert.equal(s.adr, 10000); assert.equal(s.revpar, 5000);
  assert.equal(s.room_revenue, 20000); assert.equal(s.open_folio_balance, 2 * 11800);
});

test("HTTP: login, CSRF header, role permissions, backup is owner-only", async () => {
  const { db, std } = hotel();
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  createUser(db, { username: "hkeeper", name: "Maid", role: "housekeeping", password: "correct-horse-2" });
  const server = createServer(createApp(db)).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, cookie, csrf = true } = {}) => {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(cookie && { cookie }), ...(csrf && method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) } });
    return { res, json: res.headers.get("content-type")?.includes("json") ? await res.json() : null };
  };
  try {
    assert.equal((await call("/api/rooms")).res.status, 401);
    assert.equal((await call("/api/login", { method: "POST", body: { username: "boss", password: "nope" } })).res.status, 401);
    assert.equal((await call("/api/login", { method: "POST", body: { username: "boss", password: "correct-horse-1" }, csrf: false })).res.status, 403);
    const owner = (await call("/api/login", { method: "POST", body: { username: "boss", password: "correct-horse-1" } })).res.headers.get("set-cookie").split(";")[0];
    const hk = (await call("/api/login", { method: "POST", body: { username: "hkeeper", password: "correct-horse-2" } })).res.headers.get("set-cookie").split(";")[0];
    assert.equal((await call("/api/rooms", { cookie: hk })).res.status, 200);
    assert.equal((await call("/api/reservations", { cookie: hk })).res.status, 403);
    assert.equal((await call("/api/employees", { cookie: hk })).res.status, 403);
    const made = await call("/api/reservations", { method: "POST", cookie: owner, body: { room_type_id: std, guest_name: "Web Guest", check_in: D, check_out: "2030-01-11" } });
    assert.equal(made.res.status, 200); assert.equal(made.json.code, "R000001");
    const bad = await call("/api/reservations", { method: "POST", cookie: owner, body: { room_type_id: std, check_in: D, check_out: "2030-01-09", guest_name: "x" } });
    assert.equal(bad.res.status, 400);
    assert.equal((await call("/api/backup", { cookie: hk })).res.status, 403);
    const backup = await call("/api/backup", { cookie: owner });
    assert.equal(backup.res.status, 200);
    assert.equal((await call("/index.html")).res.status, 200);
    assert.equal((await call("/..%2f..%2fetc/passwd")).res.status, 404);
  } finally { server.close(); }
});

test("audit 2026-12: out-of-order cannot oversell, refunds are capped, absurd amounts are refused", () => {
  const { db, std } = hotel();
  const from = "2031-03-10", to = "2031-03-12";
  book(db, std, from, to); book(db, std, from, to);
  rejects(() => setOutOfOrder(db, U, roomId(db, "101"), { from, to, reason: "x" }), "oversell");
  assert.equal(db.prepare("SELECT ooo_from FROM rooms WHERE number = '101'").get().ooo_from, null, "rolled back");
  setOutOfOrder(db, U, roomId(db, "101"), { from: "2031-04-01", to: "2031-04-05", reason: "ok on free nights" });

  const folio = book(db, std, "2031-05-01", "2031-05-02").folio_id;
  postPayment(db, U, { folio_id: folio, method: "cash", amount: 1000 });
  rejects(() => postPayment(db, U, { folio_id: folio, method: "refund", amount: -5000 }), "refund_exceeds_payment");
  postPayment(db, U, { folio_id: folio, method: "refund", amount: -1000 });
  rejects(() => postPayment(db, U, { folio_id: folio, method: "refund", amount: -1 }), "refund_exceeds_payment");

  rejects(() => postCharge(db, U, { folio_id: folio, dept: "minibar", description: "x", unit_amount: 9007199254740000, qty: 5 }))
  rejects(() => postCharge(db, U, { folio_id: folio, dept: "minibar", description: "x", unit_amount: 9_000_000_000, qty: 5 }), "amount_too_large");
  rejects(() => postCharge(db, U, { folio_id: folio, dept: "minibar", description: "x", unit_amount: 100, qty: 1000000 }));
});

test("dashboard, calendar, search and room pre-assignment", async () => {
  const { dashboard, tapeChart, globalSearch, assignRoom } = await import("../src/dashboard.js");
  const { db, std } = hotel();
  const owner = { id: 1, role: "owner" };
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('103', ?)").run(std);
  const a = book(db, std, D, "2030-01-12"), b = book(db, std, D, "2030-01-12", { guest_name: "Vikram Shah" });
  let d = dashboard(db, owner);
  assert.equal(d.arrivals.length, 2);
  assert.equal(d.kpis.occupancy_pct, 0);
  assert.equal(d.kpis.arrivals_due, 2);
  checkIn(db, U, a.id, roomId(db, "101"));
  d = dashboard(db, owner);
  assert.equal(d.kpis.occupancy_pct, 33);
  assert.equal(d.kpis.in_house, 1);
  assert.equal(d.arrivals.length, 1);
  assert.equal(d.room_counts.occupied, 1);
  assert.equal(d.horizon.length, 14);
  assert.ok(d.revenue === null || d.revenue.total >= 0);
  assert.equal(dashboard(db, { id: 2, role: "housekeeping" }).arrivals[0].balance, null, "no money for housekeeping");

  // pre-assignment: free room ok, taken room refused, wrong type refused
  assert.equal(assignRoom(db, U, b.id, roomId(db, "102")).room, "102");
  const c = book(db, std, D, "2030-01-12", { guest_name: "Third" });
  rejects(() => assignRoom(db, U, c.id, roomId(db, "102")), "room_taken");
  assignRoom(db, U, b.id, null);
  const deluxe = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Deluxe', 20000)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(deluxe);
  rejects(() => assignRoom(db, U, b.id, roomId(db, "201")), "wrong_type");

  const tape = tapeChart(db, D, 7);
  assert.equal(tape.dates.length, 7);
  assert.equal(tape.rooms.find((r) => r.number === "101").stays[0].code, a.code ?? tape.rooms.find((r) => r.number === "101").stays[0].code);
  assert.ok(tape.unassigned.length >= 1);
  assert.equal(globalSearch(db, "Vikram", owner).reservations.length, 1);
  assert.equal(globalSearch(db, "10", owner).rooms.length, 3);
  assert.equal(globalSearch(db, "a", owner).reservations.length, 0, "needs 2+ characters");
});
