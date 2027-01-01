// Groups, part 2 (#18): quote flow, deposit schedule with reminders and release, attrition, routing rules, .xlsx and re-import, contract text.
import test from "node:test";
import assert from "node:assert/strict";
import { openDb, setSetting } from "../src/db.js";
import { hotel } from "../test-support/hotel.js";
import { makeXlsx, zip } from "../test-support/makexlsx.js";
import { readXlsx } from "../src/xlsx.js";
import * as G from "../src/groups.js";
import { groupContractHtml } from "../src/groupdoc.js";
import { checkIn, getReservation, roomTypeAvailability } from "../src/stays.js";
import { postCharge, postPayment, runNightAudit, folioDetail } from "../src/billing.js";
import { listMessages } from "../src/messages.js";

const OWNER = { id: 1, role: "owner" };
function setup(rooms = 6) {
  const h = hotel({ std: rooms, dlx: 1 });
  const g = G.createGroup(h.db, OWNER, { name: "Rao Wedding", contact_name: "Asha Rao", contact_email: "asha@example.com", contact_phone: "+911234567890", arrival: "2030-03-10", departure: "2030-03-13", cutoff_date: "2030-03-09",
    blocks: [{ room_type_id: h.s, rooms: 4, rate: 9000 }] });
  return { ...h, g };
}
const code = (fn) => { try { fn(); } catch (e) { return e.code ?? e.message; } return null; };

test("group status flow: tentative -> quoted -> definite, in that order, audited", () => {
  const { db, g } = setup();
  assert.equal(G.groupDetail(db, g.id).group.stage, "tentative");
  assert.equal(code(() => G.updateGroup(db, OWNER, g.id, { status: "definite" })), "conflict", "a quote comes first");
  assert.equal(G.updateGroup(db, OWNER, g.id, { status: "quoted" }).group.stage, "quoted");
  assert.equal(G.listGroups(db)[0].stage, "quoted");
  assert.equal(roomTypeAvailability(db, db.prepare("SELECT id FROM room_types WHERE name = 'Standard'").get().id, "2030-03-10", "2030-03-13").min_available, 2, "a quoted group holds its rooms like a tentative one");
  assert.equal(G.updateGroup(db, OWNER, g.id, { status: "definite" }).group.stage, "definite");
  assert.equal(G.updateGroup(db, OWNER, g.id, { status: "quoted" }).group.stage, "quoted", "can be reopened");
  assert.equal(G.updateGroup(db, OWNER, g.id, { status: "tentative" }).group.stage, "tentative");
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'group.update'").get().c >= 4);
});

test("deposit schedule: instalments settle in order from master-bill payments; reminders once; overdue; optional auto-release keeps named guests", () => {
  const { db, s, g } = setup(); setSetting(db, "messages_enabled", "1");
  assert.equal(code(() => G.setDeposits(db, OWNER, g.id, { schedule: [{ due_date: "nope", amount: 100 }] })), "bad_request");
  assert.equal(code(() => G.setDeposits(db, OWNER, g.id, { schedule: [{ due_date: "2030-03-20", amount: 100 }] })), "bad_request", "after departure");
  const st = G.setDeposits(db, OWNER, g.id, { schedule: [{ label: "Balance", due_date: "2030-03-07", amount: 30000 }, { label: "Booking deposit", due_date: "2030-03-06", amount: 20000 }], remind_days: 2, auto_release_unpaid: true, release_grace_days: 1 });
  assert.deepEqual(st.instalments.map((x) => [x.seq, x.label, x.amount, x.state]), [[1, "Booking deposit", 20000, "upcoming"], [2, "Balance", 30000, "upcoming"]], "sorted by due date");
  G.importRoomingList(db, OWNER, g.id, "guest_name\nA One\nB Two\n");
  // 2030-03-04 is the business date: nothing due yet, no reminder (due 03-06, remind 2 days before = 03-04 → yes!)
  setSetting(db, "business_date", "2030-03-04");
  let t = G.depositTick(db); assert.equal(t.reminded, 1, "the first instalment is due in 2 days");
  assert.equal(G.depositTick(db).reminded, 0, "reminded once, not every minute");
  const msgs = listMessages(db).filter((m) => m.template === "group_notice");
  assert.ok(msgs.length >= 1); assert.match(msgs[0].body, /Booking deposit.*200\.00.*2030-03-06/s); assert.equal(msgs[0].reservation_id, null);
  // a part payment settles the first instalment partly
  const master = db.prepare("SELECT master_folio_id m FROM room_groups WHERE id = ?").get(g.id).m;
  postPayment(db, OWNER, { folio_id: master, method: "bank", amount: 15000 });
  let d = G.groupDetail(db, g.id).deposits; assert.deepEqual([d.instalments[0].paid, d.instalments[0].outstanding, d.instalments[0].state, d.paid], [15000, 5000, "upcoming", 15000]);
  // later: first instalment overdue -> one overdue notice, then release after the grace days
  setSetting(db, "business_date", "2030-03-07");
  t = G.depositTick(db); assert.equal(t.reminded, 2, "an overdue notice for the first instalment, and a reminder that the second is due today"); assert.equal(t.released, 0, "still inside the grace period");
  assert.equal(G.groupDetail(db, g.id).deposits.overdue, 5000);
  setSetting(db, "business_date", "2030-03-08");
  t = G.depositTick(db); assert.equal(t.released, 1);
  const after = G.groupDetail(db, g.id);
  assert.equal(after.group.holding, false, "unpicked rooms are back on sale");
  assert.equal(roomTypeAvailability(db, s, "2030-03-10", "2030-03-13").min_available, 4, "6 rooms - 2 named guests; the 2 unpicked rooms are released");
  assert.equal(after.members.filter((m) => m.status === "reserved").length, 2, "named guests keep their rooms");
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'group.auto_release'").get().c === 1);
  assert.equal(G.depositTick(db).released, 0, "nothing more to release");
  // paying everything clears overdue
  postPayment(db, OWNER, { folio_id: master, method: "bank", amount: 35000 });
  assert.equal(G.groupDetail(db, g.id).deposits.instalments.every((x) => x.state === "paid"), true);
});

test("auto-release is off unless the owner asks for it", () => {
  const { db, g } = setup();
  G.setDeposits(db, OWNER, g.id, { schedule: [{ due_date: "2030-03-05", amount: 1000 }] });
  setSetting(db, "business_date", "2030-03-09"); // far past due
  assert.equal(G.depositTick(db).released, 0); assert.equal(G.groupDetail(db, g.id).group.holding, true, "still holding its rooms");
  assert.equal(db.prepare("SELECT cutoff_date c FROM room_groups WHERE id = ?").get(g.id).c, "2030-03-09", "the cut-off was not touched");
});

test("attrition: allowed shortfall, charge after the cut-off at the block rate, posted once to the master bill, shown in the contract", () => {
  const { db, g } = setup();
  assert.deepEqual(G.groupDetail(db, g.id).attrition, { clause: false });
  assert.equal(code(() => G.setAttrition(db, OWNER, g.id, { attrition_bp: 20000 })), "bad_request");
  const rep = G.setAttrition(db, OWNER, g.id, { attrition_bp: 2000, attrition_charge_bp: 8000 });
  // 4 rooms x 3 nights = 12 room nights; 20% allowed = floor(2.4) = 2
  G.importRoomingList(db, OWNER, g.id, "guest_name\nA One\nB Two\n"); // 2 rooms x 3 nights = 6 realised
  const r = G.groupDetail(db, g.id).attrition.lines[0];
  assert.deepEqual([r.contracted, r.realised, r.allowed_shortfall, r.chargeable_shortfall, r.charge], [12, 6, 2, 4, Math.round(4 * 9000 * 0.8)]);
  assert.equal(rep.assessable, false); assert.equal(code(() => G.postAttrition(db, OWNER, g.id)), "conflict", "not before the cut-off has passed");
  setSetting(db, "business_date", "2030-03-10");
  assert.equal(G.groupDetail(db, g.id).attrition.assessable, true);
  const posted = G.postAttrition(db, OWNER, g.id); assert.equal(posted.charge, 28800);
  const master = db.prepare("SELECT master_folio_id m FROM room_groups WHERE id = ?").get(g.id).m;
  const lines = db.prepare("SELECT dept, amount, description FROM folio_lines WHERE folio_id = ?").all(master);
  assert.equal(lines.length, 1); assert.equal(lines[0].amount, 28800); assert.match(lines[0].description, /Attrition charge .*4 Standard room nights/);
  assert.equal(code(() => G.postAttrition(db, OWNER, g.id)), "conflict", "once only");
  assert.equal(code(() => G.setAttrition(db, OWNER, g.id, { attrition_bp: 0 })), "conflict", "no changing it after posting");
  assert.match(groupContractHtml(db, g.id), /may use up to 20% fewer/);
  // no shortfall beyond the allowance: nothing to post
  const h2 = setup(); G.setAttrition(h2.db, OWNER, h2.g.id, { attrition_bp: 5000 }); G.importRoomingList(h2.db, OWNER, h2.g.id, "guest_name\nA\nB\n"); setSetting(h2.db, "business_date", "2030-03-10");
  assert.equal(code(() => G.postAttrition(h2.db, OWNER, h2.g.id)), "conflict");
});

test("routing rules: each department goes to the master bill or stays with the guest; an included package follows the room rule; a closed master never swallows charges", () => {
  const { db, s, g } = setup();
  G.importRoomingList(db, OWNER, g.id, "guest_name\nPax One\nPax Two\n");
  const members = db.prepare("SELECT id FROM reservations WHERE group_id = ? ORDER BY id").all(g.id), rooms = db.prepare("SELECT id FROM rooms WHERE room_type_id = ? ORDER BY number").all(s);
  setSetting(db, "business_date", "2030-03-10");
  members.forEach((m, i) => checkIn(db, OWNER, m.id, rooms[i].id));
  const own = (i) => getReservation(db, members[i].id).folios[0].id, master = db.prepare("SELECT master_folio_id m FROM room_groups WHERE id = ?").get(g.id).m;
  const routes = G.setRoutes(db, OWNER, g.id, [{ dept: "room", to_master: true }, { dept: "restaurant", to_master: true }, { dept: "minibar", to_master: false }]);
  assert.equal(routes.find((r) => r.dept === "restaurant").to_master, true); assert.equal(G.groupDetail(db, g.id).group.master_room_billing, true, "the old flag follows the room rule");
  postCharge(db, OWNER, { folio_id: own(0), dept: "restaurant", description: "Dinner", unit_amount: 2500 });
  postCharge(db, OWNER, { folio_id: own(0), dept: "minibar", description: "Minibar", unit_amount: 700 });
  postCharge(db, OWNER, { folio_id: own(1), dept: "laundry", description: "Laundry", unit_amount: 300 });
  const at = (f) => db.prepare("SELECT dept, description, amount FROM folio_lines WHERE folio_id = ? ORDER BY id").all(f).map((x) => ({ ...x }));
  assert.deepEqual(at(master).map((x) => [x.dept, x.amount]), [["restaurant", 2500]]); assert.match(at(master)[0].description, /Dinner · Pax One/, "names the guest");
  assert.deepEqual(at(own(0)).map((x) => x.dept), ["minibar"]); assert.deepEqual(at(own(1)).map((x) => x.dept), ["laundry"]);
  // room nights follow the room rule at night audit
  runNightAudit(db, OWNER);
  assert.equal(at(master).filter((x) => x.dept === "room").length, 2);
  // switch room to the guests: the next night is on their own bills
  G.setRoutes(db, OWNER, g.id, [{ dept: "room", to_master: false }]);
  runNightAudit(db, OWNER);
  assert.equal(at(own(0)).filter((x) => x.dept === "room").length, 1); assert.equal(at(master).filter((x) => x.dept === "room").length, 2);
  // a closed master bill: charges stay with the guest
  db.prepare("UPDATE folios SET status = 'closed' WHERE id = ?").run(master);
  postCharge(db, OWNER, { folio_id: own(1), dept: "restaurant", description: "Late dinner", unit_amount: 100 });
  assert.equal(at(own(1)).filter((x) => x.description === "Late dinner").length, 1);
  assert.equal(code(() => G.setRoutes(db, OWNER, g.id, [{ dept: "Bad Dept!", to_master: true }])), "bad_request");
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'group.routes'").get().c >= 2);
  // the master statement is a normal folio
  assert.ok(folioDetail(db, master));
});

test("xlsx: reads a plain sheet (shared or inline strings, numbers, date cells) and refuses everything else with a clear message", () => {
  const rows = [["guest_name", "room_type", "adults", "check_in"], ["Anita Rao", "Standard", 2, { date: 47552 }], ["Ravi & Sons <VIP>", "Standard", 1, "2030-03-10"]];
  const r = readXlsx(makeXlsx(rows));
  assert.deepEqual(r[0], ["guest_name", "room_type", "adults", "check_in"]); assert.deepEqual(r[1], ["Anita Rao", "Standard", "2", "2030-03-10"], "serial 47552 is 2030-03-10"); assert.equal(r[2][0], "Ravi & Sons <VIP>");
  assert.deepEqual(readXlsx(makeXlsx(rows, { inline: true })), r); assert.deepEqual(readXlsx(makeXlsx(rows, { deflate: false })), r);
  assert.equal(readXlsx(makeXlsx([["d"], [{ date: 46000 }]], { date1904: true }))[1][0], "2026-01-02".replace("2026-01-02", new Date(Date.UTC(1904, 0, 1) + 46000 * 864e5).toISOString().slice(0, 10)));
  const bad = (buf, re) => assert.throws(() => readXlsx(buf), (e) => re.test(e.message) && e.status === 400);
  bad(Buffer.from("guest_name,room\nA,B\n"), /not an Excel \.xlsx/);
  bad(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(100)]), /old Excel \(\.xls\) or a password/);
  bad(makeXlsx(rows, { macros: true }), /macros/);
  bad(makeXlsx(rows, { sheets: 2 }), /2 sheets/);
  bad(zip({ "a.txt": "hello" }, { encrypt: true }), /encrypted/);
  bad(zip({ "xl/workbook.xml": "<workbook/>" }), /no sheet/);
  bad(Buffer.alloc(800_000, 1), /larger than 700 KB/);
  bad(makeXlsx([["a"]]).subarray(0, 60), /damaged|not an Excel/);
  const big = Array.from({ length: 2100 }, (_, i) => ["row" + i]); bad(makeXlsx(big), /too many rows/);
  bad(makeXlsx([[""], [""]]), /empty/);
});

test("rooming list from an .xlsx file imports like the CSV; a bad file changes nothing", () => {
  const { db, g } = setup();
  const file = makeXlsx([["Guest name", "room type", "adults", "children", "email"], ["Anita Rao", "Standard", 2, 1, "anita@example.com"], ["Ravi Rao", "Standard", 1, 0, ""]]);
  const dry = G.importRoomingFile(db, OWNER, g.id, { xlsx_base64: file.toString("base64"), dryRun: true });
  assert.deepEqual([dry.dry_run, dry.created, dry.rows.length], [true, 2, 2]); assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 0);
  const done = G.importRoomingFile(db, OWNER, g.id, { xlsx_base64: file.toString("base64") });
  assert.equal(done.created.length, 2); assert.equal(db.prepare("SELECT children FROM reservations WHERE group_id = ? ORDER BY id").get(g.id).children, 1);
  assert.throws(() => G.importRoomingFile(db, OWNER, g.id, { xlsx_base64: Buffer.from("not a workbook").toString("base64") }), /not an Excel/);
  assert.throws(() => G.importRoomingFile(db, OWNER, g.id, { xlsx_base64: "@@@" }), /could not be read/);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 2);
});

test("re-import edits members it matches by guest name and dates, adds the rest, refuses room-type changes and ambiguous matches", () => {
  const { db, g } = setup();
  G.importRoomingList(db, OWNER, g.id, "guest_name,adults,notes,email\nAnita Rao,1,,\nRavi Rao,1,,\n");
  const csv2 = "guest_name,adults,notes,email\nanita  rao,2,Needs a cot,anita@example.com\nRavi Rao,1,,\nNew Person,1,,\n";
  const dry = G.importRoomingList(db, OWNER, g.id, csv2, { dryRun: true, update: true });
  assert.deepEqual([dry.created, dry.updated, dry.unchanged], [1, 1, 1]); assert.deepEqual(dry.rows.map((x) => x.action), ["update", "unchanged", "create"]);
  const done = G.importRoomingList(db, OWNER, g.id, csv2, { update: true });
  assert.deepEqual([done.created.length, done.updated.length, done.unchanged], [1, 1, 1]);
  const a = db.prepare("SELECT r.adults, r.notes, gu.email FROM reservations r JOIN guests gu ON gu.id = r.guest_id WHERE gu.name = 'Anita Rao'").get();
  assert.deepEqual({ ...a }, { adults: 2, notes: "Needs a cot", email: "anita@example.com" });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 3, "no duplicate for the matched guest");
  // without update mode the same list adds duplicates (the old behaviour is unchanged)
  G.importRoomingList(db, OWNER, g.id, "guest_name\nAnita Rao\n"); assert.equal(db.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 4);
  // two guests with the same name and dates: ambiguous, nothing changes
  const before = db.prepare("SELECT adults FROM reservations WHERE group_id = ? ORDER BY id").all(g.id).map((x) => x.adults);
  assert.throws(() => G.importRoomingList(db, OWNER, g.id, "guest_name,adults\nAnita Rao,3\n", { update: true }), (e) => e.code === "rooming_list_invalid" && /ambiguous/.test(e.extra.errors[0].error));
  assert.deepEqual(db.prepare("SELECT adults FROM reservations WHERE group_id = ? ORDER BY id").all(g.id).map((x) => x.adults), before);
  // a room type change is refused, and the whole list with it
  G.setBlock(db, OWNER, g.id, { room_type_id: db.prepare("SELECT id FROM room_types WHERE name = 'Deluxe'").get().id, rooms: 1, rate: 15000 });
  assert.throws(() => G.importRoomingList(db, OWNER, g.id, "guest_name,room_type\nRavi Rao,Deluxe\n", { update: true }), (e) => /different room type/.test(e.extra.errors[0].error));
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'group.rooming_list'").get().c >= 3);
});

test("group quote / contract: block, rates, cut-off, deposits, attrition, terms in the hotel's own words, and no legal text of ours", () => {
  const { db, g } = setup();
  G.setDeposits(db, OWNER, g.id, { schedule: [{ label: "Deposit", due_date: "2030-03-05", amount: 12345 }] });
  G.setAttrition(db, OWNER, g.id, { attrition_bp: 1000, attrition_charge_bp: 10000 });
  G.updateGroup(db, OWNER, g.id, { contract_terms: "Cancellation: 30 days notice <b>required</b>.", status: "quoted" });
  let html = groupContractHtml(db, g.id, OWNER);
  assert.match(html, /Group quote/); assert.match(html, /not a confirmed booking/); assert.match(html, /Rao Wedding/); assert.match(html, /2030-03-10 to 2030-03-13/); assert.match(html, /2030-03-09/);
  assert.match(html, /\$90\.00/); assert.match(html, /\$1,080\.00/, "4 rooms x 3 nights x 90.00"); assert.match(html, /\$123\.45/); assert.match(html, /up to 10% fewer/);
  assert.match(html, /Cancellation: 30 days notice &lt;b&gt;required&lt;\/b&gt;/, "terms are escaped"); assert.match(html, /reviewed by a lawyer/);
  G.updateGroup(db, OWNER, g.id, { status: "definite" });
  assert.match(groupContractHtml(db, g.id), /Group contract/);
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'group.document'").get().c >= 2);
  const h2 = setup(); assert.match(groupContractHtml(h2.db, h2.g.id), /has not written group-specific terms/);
  G.cancelGroup(h2.db, OWNER, h2.g.id, { reason: "test" }); assert.throws(() => groupContractHtml(h2.db, h2.g.id), /cancelled/);
});
