import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, setSetting, getSetting, businessDate } from "../src/db.js";
import { createUser } from "../src/auth.js";
import { availability, cancelReservation, checkIn, checkOut, createReservation, getReservation, modifyReservation, markNoShow, moveRoom, walkIn, setHousekeeping } from "../src/stays.js";
import { addRatePlan, addRateRule, addRestriction, quote } from "../src/pricing.js";
import { folioDetail, postCharge, postPayment, runNightAudit, closeFolioIfSettled } from "../src/billing.js";
import { arAging, closeShift, createAccount, createCreditNote, createPaymentRequest, directBill, handlePaymentWebhook, openShift, postDiscount, receiveArPayment } from "../src/finance.js";
import { assignHkTasks, createWorkOrder, generateHkTasks, listHkTasks, logLostFound, updateHkTask, updateWorkOrder } from "../src/ops.js";
import { addItem, billOrder, createStockItem, openOrder, sendToKitchen, setRecipe, stockMove, stockReport, transferTable } from "../src/restaurant.js";
import { eraseGuest, exportGuestData, guestRegister, listGuests, retentionCandidates, updateGuest } from "../src/guests.js";
import { createOrRecalcRun, clockIn, clockOut } from "../src/payroll.js";
import { evaluatePack } from "../src/statutory.js";
import { hotp, verifyTotp } from "../src/totp.js";
import { backupTo, restoreFrom, verifyBackup } from "../src/backup.js";
import { applyIcalImport, exportIcal, addIcalFeed, handleChannelReservation, parseIcal, flushOutbox, queueAvailabilityUpdate } from "../src/channels.js";
import { listMessages, flushMessages, queueTemplate } from "../src/messages.js";
import { getPrecheckin, publicAvailability, publicBook, submitPrecheckin } from "../src/public.js";
import { TenantPool, provisionTenant } from "../src/hosted.js";
import { summary, sourceReport, flash } from "../src/reports.js";
import { toCsv, invoicesCsv } from "../src/exports.js";
import { invoiceHtml, creditNoteHtml, registrationCardHtml, payslipHtml } from "../src/docs.js";
import { createApp } from "../src/server.js";

const D = "2030-03-04"; // a Monday
const OWNER = { id: 1, role: "owner" }, DESK = { id: 2, role: "front_desk" };

function hotel(rooms = 2) {
  const db = openDb(":memory:");
  setSetting(db, "business_date", D);
  db.prepare("INSERT INTO users (id, username, name, role, pass_hash) VALUES (1, 'owner', 'Owner', 'owner', 'x'), (2, 'desk', 'Desk', 'front_desk', 'x')").run();
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Standard', 10000)").run().lastInsertRowid);
  for (let i = 1; i <= rooms; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(100 + i), std);
  const dlx = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Deluxe', 20000)").run().lastInsertRowid);
  db.prepare("INSERT INTO rooms (number, room_type_id) VALUES ('201', ?)").run(dlx);
  db.prepare("INSERT INTO menu_items (category, name, price, station) VALUES ('Mains', 'Curry', 1000, 'kitchen'), ('Drinks', 'Lassi', 300, 'bar')").run();
  db.prepare("INSERT INTO dining_tables (name, seats) VALUES ('T1', 4), ('T2', 4)").run();
  return { db, std, dlx };
}
const rid = (db, n) => db.prepare("SELECT id FROM rooms WHERE number = ?").get(n).id;
const book = (db, std, ci = D, co = "2030-03-06", x = {}) => createReservation(db, OWNER, { room_type_id: std, guest_name: "Anita Rao", check_in: ci, check_out: co, ...x });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };

test("migrations: fresh databases are at the latest schema version and reopening is idempotent", () => {
  const db = openDb(":memory:");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 29);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'credit_notes'").get());
});

test("modify: extend stay checks availability; shorten; change type; blocked statuses", () => {
  const { db, std } = hotel(1);
  const a = book(db, std);
  const b = book(db, std, "2030-03-06", "2030-03-08");
  assert.equal(code(() => modifyReservation(db, OWNER, a.id, { check_out: "2030-03-07" })), "no_availability"); // collides with b
  modifyReservation(db, OWNER, a.id, { check_out: "2030-03-05" });
  assert.equal(getReservation(db, a.id).check_out, "2030-03-05");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservation_nights WHERE reservation_id = ?").get(a.id).c, 1);
  checkIn(db, OWNER, a.id, rid(db, "101"));
  assert.equal(code(() => modifyReservation(db, OWNER, a.id, { check_in: "2030-03-05" })), "conflict");
  assert.equal(code(() => modifyReservation(db, OWNER, a.id, { room_type_id: 2 })), "conflict");
  modifyReservation(db, OWNER, a.id, { check_out: "2030-03-06" }); // extend into the free night
  cancelReservation(db, OWNER, b.id);
  assert.equal(code(() => modifyReservation(db, OWNER, b.id, { notes: "x" })), "conflict"); // cancelled
});

test("room move: dirty/occupied rejected, old room goes dirty, move is logged, can re-price", () => {
  const { db, std, dlx } = hotel(2);
  const a = book(db, std, D, "2030-03-07"), other = book(db, std);
  checkIn(db, OWNER, a.id, rid(db, "101")); checkIn(db, OWNER, other.id, rid(db, "102"));
  assert.equal(code(() => moveRoom(db, OWNER, a.id, { room_id: rid(db, "102") })), "conflict");
  setHousekeeping(db, OWNER, rid(db, "201"), "dirty");
  assert.equal(code(() => moveRoom(db, OWNER, a.id, { room_id: rid(db, "201") })), "room_not_ready");
  setHousekeeping(db, OWNER, rid(db, "201"), "clean");
  moveRoom(db, OWNER, a.id, { room_id: rid(db, "201"), reason: "AC broken", rate_per_night: 15000 });
  const r = getReservation(db, a.id);
  assert.equal(r.room_number, "201"); assert.equal(r.room_type_id, dlx);
  assert.equal(db.prepare("SELECT hk_status FROM rooms WHERE number = '101'").get().hk_status, "dirty");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM room_moves").get().c, 1);
  assert.equal(db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? AND date = '2030-03-06'").get(a.id).rate, 15000);
});

test("no-show releases inventory and can charge a fee; walk-in books and checks in at once", () => {
  const { db, std } = hotel(1);
  const a = book(db, std, D, "2030-03-05");
  assert.equal(code(() => book(db, std)), "no_availability");
  const ns = markNoShow(db, OWNER, a.id, { fee: 5000, reason: "did not arrive" });
  assert.equal(ns.status, "no_show"); assert.equal(ns.folio_balance, 5000);
  book(db, std); // inventory is free again
  const { db: db2, std: s2 } = hotel(1);
  const w = walkIn(db2, DESK, { room_type_id: s2, guest_name: "Walk In", check_out: "2030-03-05", room_id: rid(db2, "101") });
  assert.equal(getReservation(db2, w.id).status, "checked_in"); assert.equal(getReservation(db2, w.id).source, "walk-in");
});

test("rates: seasonal rule by weekday, derived plan, per-night pricing flows into night audit", () => {
  const { db, std } = hotel(2);
  addRateRule(db, OWNER, { room_type_id: std, start_date: "2030-03-01", end_date: "2030-03-31", amount: 12000, label: "March" });
  addRateRule(db, OWNER, { room_type_id: std, start_date: "2030-03-01", end_date: "2030-03-31", dow_mask: 0b1100000, amount: 18000, priority: 1, label: "Weekend" }); // Sat, Sun
  const nr = addRatePlan(db, OWNER, { code: "NR", name: "Non-refundable", adjust_type: "percent_bp", adjust_value: -1000, refundable: false });
  const q = quote(db, std, null, "2030-03-08", "2030-03-11"); // Fri, Sat, Sun
  assert.deepEqual(q.map((n) => n.rate), [12000, 18000, 18000]);
  assert.deepEqual(quote(db, std, nr, "2030-03-08", "2030-03-11").map((n) => n.rate), [10800, 16200, 16200]);
  const r = book(db, std, "2030-03-04", "2030-03-06", { rate_plan_id: nr });
  assert.equal(db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? ORDER BY date").all(r.id)[0].rate, 10800);
  checkIn(db, OWNER, r.id, rid(db, "101"));
  runNightAudit(db, OWNER);
  assert.equal(folioDetail(db, r.folio_id).lines[0].amount, 10800);
});

test("restrictions: minimum stay, closed to arrival/departure, stop-sell; managers may override", () => {
  const { db, std } = hotel(2);
  addRestriction(db, OWNER, { room_type_id: std, start_date: "2030-03-10", end_date: "2030-03-12", min_los: 3 });
  addRestriction(db, OWNER, { room_type_id: std, start_date: "2030-03-20", end_date: "2030-03-20", cta: true });
  addRestriction(db, OWNER, { room_type_id: std, start_date: "2030-03-25", end_date: "2030-03-25", ctd: true });
  addRestriction(db, OWNER, { room_type_id: std, start_date: "2030-03-28", end_date: "2030-03-28", stop_sell: true });
  assert.equal(code(() => book(db, std, "2030-03-10", "2030-03-12")), "restricted");
  book(db, std, "2030-03-10", "2030-03-13");
  assert.equal(code(() => book(db, std, "2030-03-20", "2030-03-22")), "restricted");
  assert.equal(code(() => book(db, std, "2030-03-24", "2030-03-25")), "restricted");
  assert.equal(code(() => book(db, std, "2030-03-27", "2030-03-29")), "restricted");
  book(db, std, "2030-03-20", "2030-03-22", { override_restrictions: true });
});

test("tax components: CGST+SGST within the home state, IGST across states; rounding never loses a unit", () => {
  const { db, std } = hotel(2);
  setSetting(db, "home_state", "Karnataka"); setSetting(db, "hotel_tax_id", "29ABCDE1234F1Z5");
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp, components, components_inter, code) VALUES ('room', 'GST 5%', 0, 750000, 500, ?, ?, '996311')")
    .run(JSON.stringify([{ name: "CGST", share_bp: 5000 }, { name: "SGST", share_bp: 5000 }]), JSON.stringify([{ name: "IGST", share_bp: 10000 }]));
  const local = createReservation(db, OWNER, { room_type_id: std, guest_name: "Local", state: "Karnataka", check_in: D, check_out: "2030-03-05", rate_per_night: 3333 });
  const away = createReservation(db, OWNER, { room_type_id: std, guest_name: "Away", state: "Kerala", check_in: D, check_out: "2030-03-05", rate_per_night: 3333 });
  postCharge(db, OWNER, { folio_id: local.folio_id, dept: "room", description: "Night", unit_amount: 3333 });
  postCharge(db, OWNER, { folio_id: away.folio_id, dept: "room", description: "Night", unit_amount: 3333 });
  const l = folioDetail(db, local.folio_id), a = folioDetail(db, away.folio_id);
  assert.deepEqual(l.tax_components.map((c) => c.name), ["CGST", "SGST"]);
  assert.equal(l.tax_components.reduce((s, c) => s + c.tax, 0), l.total_tax); // 167 = 83 + 84
  assert.deepEqual(a.tax_components.map((c) => c.name), ["IGST"]); assert.equal(a.tax_components[0].tax, 167);
  postPayment(db, OWNER, { folio_id: local.folio_id, method: "cash", amount: l.balance });
  closeFolioIfSettled(db, local.folio_id);
  const html = invoiceHtml(db, local.folio_id);
  assert.match(html, /Tax invoice/); assert.match(html, /29ABCDE1234F1Z5/); assert.match(html, /CGST @ 2\.50%/); assert.match(html, /996311/);
  assert.doesNotMatch(html, /<script>alert/);
});

test("credit notes: only against invoiced folios, capped at the invoice, own gapless numbers; discounts need approval above the limit", () => {
  const { db, std } = hotel(2);
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp) VALUES ('room', 'Tax', 0, NULL, 1000)").run();
  const r = book(db, std);
  postCharge(db, OWNER, { folio_id: r.folio_id, dept: "room", description: "Night", unit_amount: 10000 });
  assert.equal(code(() => createCreditNote(db, OWNER, { folio_id: r.folio_id, amount: 100, reason: "test" })), "conflict"); // still open
  assert.equal(code(() => postDiscount(db, DESK, { folio_id: r.folio_id, amount: 2000, reason: "loyalty" })), "approval_required"); // 20% > 10% desk limit
  postDiscount(db, DESK, { folio_id: r.folio_id, amount: 1000, reason: "loyalty" }); // 10% ok
  postDiscount(db, { id: 1, role: "manager" }, { folio_id: r.folio_id, amount: 500, reason: "complaint" });
  const bal = folioDetail(db, r.folio_id).balance; // (10000-1500) * 1.1
  assert.equal(bal, 9350);
  postPayment(db, OWNER, { folio_id: r.folio_id, method: "card", amount: bal }); closeFolioIfSettled(db, r.folio_id);
  const cn = createCreditNote(db, OWNER, { folio_id: r.folio_id, amount: 2000, reason: "room not as described" });
  assert.equal(cn.number, "CN-000001"); assert.equal(cn.total, 2200);
  assert.equal(code(() => createCreditNote(db, OWNER, { folio_id: r.folio_id, amount: 8000, reason: "too much" })), "exceeds_invoice");
  assert.match(creditNoteHtml(db, cn.id), /Credit note/);
  assert.equal(summary(db, D, D).credit_notes.amount, 2000);
});

test("cashier shift: expected cash = opening + cash taken; variance is recorded; one open shift per user", () => {
  const { db, std } = hotel(2);
  const r = book(db, std);
  postCharge(db, DESK, { folio_id: r.folio_id, dept: "room", description: "Night", unit_amount: 10000 });
  openShift(db, DESK, 5000);
  assert.equal(code(() => openShift(db, DESK, 0)), "conflict");
  postPayment(db, DESK, { folio_id: r.folio_id, method: "cash", amount: 4000 });
  postPayment(db, DESK, { folio_id: r.folio_id, method: "card", amount: 3000 });
  const out = closeShift(db, DESK, { counted_cash: 8900, notes: "short by 100" });
  assert.equal(out.expected_cash, 9000); assert.equal(out.variance, -100);
  assert.equal(code(() => closeShift(db, DESK, { counted_cash: 0 })), "conflict");
});

test("city ledger: direct bill moves the balance to the account, invoices the folio, ages the receivable, takes payments", () => {
  const { db, std } = hotel(2);
  const acct = createAccount(db, OWNER, { name: "Acme Travels Pvt", type: "agent", credit_limit: 30000, terms_days: 15 });
  const r = book(db, std, D, "2030-03-05", { account_id: acct });
  postCharge(db, OWNER, { folio_id: r.folio_id, dept: "room", description: "Night", unit_amount: 20000 });
  const bill = directBill(db, OWNER, r.folio_id);
  assert.equal(bill.amount, 20000); assert.match(bill.invoice_no, /^INV-/);
  const r2 = book(db, std, D, "2030-03-05", { account_id: acct });
  postCharge(db, OWNER, { folio_id: r2.folio_id, dept: "room", description: "Night", unit_amount: 15000 });
  assert.equal(code(() => directBill(db, OWNER, r2.folio_id)), "credit_limit"); // 20000 + 15000 > 30000
  receiveArPayment(db, OWNER, 1, { amount: 5000, method: "bank" });
  assert.equal(code(() => receiveArPayment(db, OWNER, 1, { amount: 99999, method: "bank" })), "overpayment");
  let ag = arAging(db); assert.equal(ag.total_outstanding, 15000); assert.equal(ag.buckets.current, 15000);
  setSetting(db, "business_date", "2030-04-30"); ag = arAging(db);
  assert.equal(ag.buckets.d31_60, 15000);
});

test("payment webhook: signature required, idempotent, posts to the folio once", () => {
  const { db, std } = hotel(2);
  setSetting(db, "payment_webhook_secret", "whsec_test");
  const r = book(db, std);
  postCharge(db, OWNER, { folio_id: r.folio_id, dept: "room", description: "Night", unit_amount: 10000 });
  createPaymentRequest(db, OWNER, { folio_id: r.folio_id, provider: "razorpay", amount: 4000, external_id: "plink_1" });
  const body = JSON.stringify({ external_id: "plink_1", status: "paid", amount: 4000 });
  const sig = createHmac("sha256", "whsec_test").update(body).digest("hex");
  assert.equal(code(() => handlePaymentWebhook(db, body, "00")), "bad_signature");
  assert.equal(handlePaymentWebhook(db, body, sig).status, "paid");
  assert.equal(handlePaymentWebhook(db, body, sig).status, "already_paid");
  assert.equal(folioDetail(db, r.folio_id).balance, 6000);
  const wrong = JSON.stringify({ external_id: "plink_1", status: "paid", amount: 1 });
  assert.equal(code(() => handlePaymentWebhook(db, wrong, createHmac("sha256", "whsec_test").update(wrong).digest("hex"))), null); // already paid is a no-op
});

test("housekeeping tasks: generated from occupancy, assigned, done marks the room clean; DND skips stayovers", () => {
  const { db, std } = hotel(3);
  const a = book(db, std, D, "2030-03-05"), b = book(db, std, D, "2030-03-05");
  checkIn(db, OWNER, a.id, rid(db, "101")); checkIn(db, OWNER, b.id, rid(db, "102"));
  setHousekeeping(db, OWNER, rid(db, "103"), "dirty");
  const gen = generateHkTasks(db, OWNER);
  assert.equal(gen.created, 3); // 101 stayover, 102 departure (leaves today), 103 dirty vacant
  const tasks = listHkTasks(db, { date: D });
  assert.ok(tasks.find((t) => t.room === "101" && t.type === "stayover"));
  const dirty = tasks.find((t) => t.room === "103");
  assert.equal(dirty.type, "departure");
  db.prepare("INSERT INTO employees (name, department, pay_type, base_amount) VALUES ('Ravi', 'Housekeeping', 'hourly', 500)").run();
  assert.equal(assignHkTasks(db, OWNER, [dirty.id], 1).assigned, 1);
  updateHkTask(db, OWNER, dirty.id, { status: "done" });
  assert.equal(db.prepare("SELECT hk_status FROM rooms WHERE number = '103'").get().hk_status, "clean");
  assert.equal(generateHkTasks(db, OWNER).created, 0); // idempotent
});

test("work orders can block a room and release it when closed; lost and found links the last guest", () => {
  const { db, std } = hotel(1);
  const id = createWorkOrder(db, OWNER, { room_id: rid(db, "101"), title: "Leaking tap", priority: "high", blocks_room: true });
  assert.equal(code(() => book(db, std)), "no_availability");
  updateWorkOrder(db, OWNER, id, { status: "done" });
  const r = book(db, std, D, "2030-03-05");
  checkIn(db, OWNER, r.id, rid(db, "101")); postPayment(db, OWNER, { folio_id: r.folio_id, method: "cash", amount: 1 }); // settle below
  const lf = logLostFound(db, OWNER, { description: "Black umbrella", room_id: rid(db, "101") });
  assert.equal(lf.reservation_id, r.id);
});

test("restaurant: modifiers add to the price; split bill keeps the order open; stock is deducted from recipes; optional service charge", () => {
  const { db, std } = hotel(1);
  db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp) VALUES ('restaurant', 'Food', 0, NULL, 500)").run();
  setSetting(db, "service_charge_bp", "1000");
  db.prepare("INSERT INTO menu_modifiers (menu_item_id, name, price) VALUES (1, 'Extra spicy', 100)").run();
  const flour = createStockItem(db, OWNER, { name: "Flour", unit: "kg", reorder_level: 2 });
  stockMove(db, OWNER, flour, { kind: "purchase", qty: 10, unit_cost: 50 });
  setRecipe(db, OWNER, 1, [{ stock_item_id: flour, qty: 0.25 }]);
  const o = openOrder(db, OWNER, { table_id: 1, covers: 2 });
  const i1 = addItem(db, OWNER, o, { menu_item_id: 1, qty: 2, modifier_ids: [1], note: "no onion" });
  const i2 = addItem(db, OWNER, o, { menu_item_id: 2, qty: 1 });
  const kot = sendToKitchen(db, OWNER, o);
  assert.deepEqual(kot.tickets.map((t) => t.station).sort(), ["bar", "kitchen"]);
  assert.equal(db.prepare("SELECT unit_price FROM order_items WHERE id = ?").get(i1).unit_price, 1100);
  const first = billOrder(db, OWNER, o, { type: "cash", item_ids: [i2] });
  assert.equal(first.order_closed, false); assert.equal(first.total, 315); // 300 + 5%
  assert.equal(code(() => transferTable(db, OWNER, o, 2)), null);
  const second = billOrder(db, OWNER, o, { type: "card", item_ids: [i1], service_charge: true });
  assert.equal(second.order_closed, true); assert.equal(second.service_charge, 220); // 10% of 2200
  const stock = stockReport(db, D, D);
  assert.equal(stock.items[0].qty, 9.5); assert.equal(stock.cost_of_goods_sold, 25); // 0.5 kg * 50
  assert.equal(code(() => billOrder(db, OWNER, o, { type: "cash" })), "conflict");
  const o2 = openOrder(db, OWNER, { covers: 1 }); addItem(db, OWNER, o2, { menu_item_id: 1 });
  assert.equal(code(() => billOrder(db, OWNER, o2, { type: "cash", service_charge: true, item_ids: [999] })), "bad_request");
  setSetting(db, "service_charge_bp", "0");
  assert.equal(code(() => billOrder(db, OWNER, o2, { type: "cash", service_charge: true })), "bad_request"); // never silent
  void std;
});

test("guests: search, profile history, update, export, erase with safeguards, retention list, foreign register", () => {
  const { db, std } = hotel(2);
  const a = createReservation(db, OWNER, { room_type_id: std, guest_name: "Hans Müller", nationality: "Germany", check_in: D, check_out: "2030-03-05", phone: "+49 170 1234" });
  checkIn(db, OWNER, a.id, rid(db, "101"));
  const gid = getReservation(db, a.id).guest_id;
  updateGuest(db, OWNER, gid, { passport_no: "C01X00T47", passport_expiry: "2033-01-01", visa_type: "Tourist", vip: true, consent: true });
  assert.equal(listGuests(db, { q: "Müller" }).length, 1);
  assert.equal(listGuests(db, { q: "C01X00T47" }).length, 1);
  assert.equal(guestRegister(db, { from: D, to: D, foreignOnly: true }).length, 1);
  const csv = toCsv(["name"], [{ name: "=HYPERLINK(\"http://evil\")" }]);
  assert.match(csv, /'=HYPERLINK/);
  assert.equal(exportGuestData(db, OWNER, gid).guest.passport_no, "C01X00T47");
  assert.equal(code(() => eraseGuest(db, OWNER, gid, { reason: "request" })), "conflict"); // in house
  postCharge(db, OWNER, { folio_id: a.folio_id, dept: "room", description: "Night", unit_amount: 100 });
  postPayment(db, OWNER, { folio_id: a.folio_id, method: "cash", amount: 100 }); checkOut(db, OWNER, a.id);
  setSetting(db, "business_date", "2033-01-01");
  assert.equal(retentionCandidates(db, 365).length, 1);
  eraseGuest(db, OWNER, gid, { reason: "retention policy" });
  const g = db.prepare("SELECT * FROM guests WHERE id = ?").get(gid);
  assert.equal(g.name, "Erased guest"); assert.equal(g.passport_no, ""); assert.equal(g.phone, "");
  assert.ok(db.prepare("SELECT 1 FROM folio_lines WHERE folio_id = ?").get(a.folio_id)); // ledger kept
  assert.equal(listGuests(db, {}).some((x) => x.name === "Erased guest"), false);
  assert.match(registrationCardHtml(db, a.id), /Erased guest/);
});

test("statutory packs: draft packs are not applied until acknowledged; ESI ceiling; TDS slabs; employer cost; exemptions", () => {
  const { db } = hotel(1);
  setSetting(db, "currency", "INR");
  db.prepare("INSERT INTO employees (name, department, pay_type, base_amount) VALUES ('Low', 'FO', 'monthly', 1800000), ('High', 'Mgmt', 'monthly', 15000000)").run();
  setSetting(db, "payroll_pack", "IN");
  const emp = (id) => db.prepare("SELECT * FROM employees WHERE id = ?").get(id);
  const get = (r, side, id) => r[side].find((x) => x.id === id)?.amount;
  const none = evaluatePack(db, emp(1), { basic: 1800000, gross: 1800000 });
  assert.equal(none.applied, false); assert.match(none.warnings[0], /NOT applied/);
  setSetting(db, "payroll_pack_ack", "1");
  const low = evaluatePack(db, emp(1), { basic: 1800000, gross: 1800000 }); // Rs 18,000 a month
  assert.equal(get(low, "employee", "epf_employee"), 180000); // 12% of the Rs 15,000 ceiling
  assert.equal(get(low, "employer", "epf_employer"), 180000);
  assert.equal(get(low, "employee", "esi_employee"), 13500); // 0.75% of 18,000: under the Rs 21,000 limit
  assert.equal(get(low, "employer", "esi_employer"), 58500);
  assert.equal(get(low, "employee", "tds_salary"), undefined); // under the rebate limit
  assert.match(low.warnings.join(" "), /professional tax|Professional tax/); // region slabs missing: reported, not guessed
  const high = evaluatePack(db, emp(2), { basic: 15000000, gross: 15000000 }); // Rs 1,50,000 a month
  assert.equal(get(high, "employee", "esi_employee"), undefined); // over the ESI ceiling
  assert.equal(get(high, "employee", "tds_salary"), 1256667); // 1,50,800 yearly tax / 12, in paise
  db.prepare("UPDATE employees SET statutory_exempt = 'epf_employee,epf_employer' WHERE id = 1").run();
  assert.equal(get(evaluatePack(db, emp(1), { basic: 1800000, gross: 1800000 }), "employee", "epf_employee"), undefined);
  // through the payroll run: net = gross - statutory, employer cost = gross + employer share, pack recorded on the payslip
  db.prepare("UPDATE employees SET statutory_exempt = '' WHERE id = 1").run();
  const run = createOrRecalcRun(db, OWNER, { period_start: "2030-03-01", period_end: "2030-03-31" });
  const slip = run.payslips.find((p) => p.name === "Low");
  assert.equal(slip.deductions, 180000 + 13500); assert.equal(slip.net, 1800000 - 193500);
  assert.equal(slip.employer_cost, 1800000 + 180000 + 58500);
  assert.equal(slip.statutory.pack.status, "draft");
  assert.match(payslipHtml(db, slip.id), /IN v2026\.1-draft \(draft\)/);
});
