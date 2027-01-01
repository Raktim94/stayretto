// #21 companions in the Form C register and online pre-check-in; #17 preferences and connecting rooms on the public page.
import test from "node:test";
import assert from "node:assert/strict";
import { setSetting } from "../src/db.js";
import { hotel } from "../test-support/hotel.js";
import { createReservation, checkIn } from "../src/stays.js";
import { addCompanion, listCompanions } from "../src/guestdata.js";
import { guestRegister } from "../src/guests.js";
import { guestRegisterCsv } from "../src/exports.js";
import { getPrecheckin, publicAvailability, publicBook, submitPrecheckin } from "../src/public.js";
import { autoAssign, connectRooms, connectedPairFree, setRoomFeatures } from "../src/roomplan.js";
import { createBooking } from "../src/booking.js";

const OWNER = { id: 1, role: "owner" };
const code = (fn) => { try { fn(); } catch (e) { return e.code ?? e.message; } return null; };

test("Form C register lists companions as lines of their own, with the lead's nationality assumed when blank, and the CSV carries them", () => {
  const { db, s } = hotel({ std: 3 });
  const r = createReservation(db, OWNER, { room_type_id: s, guest_name: "Lead Foreigner", check_in: "2030-03-04", check_out: "2030-03-06" });
  db.prepare("UPDATE guests SET nationality = 'French', passport_no = 'P123' WHERE id = (SELECT guest_id FROM reservations WHERE id = ?)").run(r.id);
  addCompanion(db, OWNER, r.id, { name: "Spouse Foreigner", relation: "spouse", age: 40, nationality: "French", id_number: "PASS-777" });
  addCompanion(db, OWNER, r.id, { name: "Child Foreigner", relation: "child", age: 6 });
  const local = createReservation(db, OWNER, { room_type_id: s, guest_name: "Local Guest", check_in: "2030-03-04", check_out: "2030-03-05" });
  db.prepare("UPDATE guests SET nationality = 'Indian' WHERE id = (SELECT guest_id FROM reservations WHERE id = ?)").run(local.id);
  addCompanion(db, OWNER, local.id, { name: "Local Friend", nationality: "German" });
  db.prepare("UPDATE reservations SET status = 'checked_in' WHERE id IN (?, ?)").run(r.id, local.id);
  const all = guestRegister(db, { from: "2030-03-04", to: "2030-03-06" });
  assert.equal(all.length, 5, "3 lead/companion lines for the foreigners' booking + 2 for the local one");
  const foreign = guestRegister(db, { from: "2030-03-04", to: "2030-03-06", foreignOnly: true });
  assert.deepEqual(foreign.map((x) => x.name).sort(), ["Child Foreigner", "Lead Foreigner", "Local Friend", "Spouse Foreigner"], "a foreign companion of a local guest counts; the local lead does not");
  const child = foreign.find((x) => x.name === "Child Foreigner");
  assert.deepEqual([child.nationality, child.nationality_assumed, child.companion_of, child.relation, child.age], ["French", "yes", "Lead Foreigner", "child", 6]);
  assert.equal(foreign.find((x) => x.name === "Spouse Foreigner").id_number, "PASS-777", "the full ID is in the export (which is audited)");
  const csv = guestRegisterCsv(db, "2030-03-04", "2030-03-06", true, OWNER);
  assert.match(csv, /companion_of,relation,age,nationality_assumed/); assert.match(csv, /Child Foreigner.*Lead Foreigner,child,6,yes/);
  assert.equal(JSON.parse(db.prepare("SELECT detail FROM audit_log WHERE action = 'pii.export' ORDER BY id DESC").get().detail).companions, 3);
});

test("online pre-check-in: companions are validated first, need the guest's confirmation, are not added twice, and appear on the page data", () => {
  const { db, s } = hotel({ std: 2 }); setSetting(db, "online_booking_enabled", "1");
  const r = createReservation(db, OWNER, { room_type_id: s, guest_name: "Pre Checker", check_in: "2030-03-10", check_out: "2030-03-12" });
  const token = db.prepare("SELECT checkin_token t FROM reservations WHERE id = ?").get(r.id).t;
  const base = { consent: true, name: "Pre Checker", nationality: "Spanish" };
  const bad = (extra) => { try { submitPrecheckin(db, token, { ...base, ...extra }, "9.9.9.9"); return null; } catch (e) { return e.message; } };
  assert.match(bad({ companions: [{ name: "A Friend" }] }), /confirm that you may give/);
  assert.match(bad({ companions: [{ name: "x" }], companions_ok: true }), /needs a name/);
  assert.match(bad({ companions: [{ name: "Okay Person", age: 200 }], companions_ok: true }), /age/);
  assert.match(bad({ companions: Array(9).fill({ name: "Nine Names" }), companions_ok: true }), /At most 8/);
  assert.equal(listCompanions(db, r.id).length, 0, "nothing was saved by a refused submission");
  assert.equal(db.prepare("SELECT nationality n FROM guests WHERE id = (SELECT guest_id FROM reservations WHERE id = ?)").get(r.id).n, "", "not even the guest's own details");
  const ok = { ...base, companions_ok: true, companions: [{ name: "Maria Lopez", relation: "spouse", age: 38, nationality: "Spanish", id_number: "ES-1234" }, { name: "Leo Lopez", relation: "child", age: 5 }] };
  assert.deepEqual(submitPrecheckin(db, token, ok, "9.9.9.9"), { ok: true, code: r.code });
  assert.equal(listCompanions(db, r.id).length, 2);
  submitPrecheckin(db, token, ok, "9.9.9.9"); assert.equal(listCompanions(db, r.id).length, 2, "sending the form again adds nobody twice");
  const page = getPrecheckin(db, token, "9.9.9.8");
  assert.deepEqual(page.companions.map((c) => c.name), ["Maria Lopez", "Leo Lopez"]); assert.ok(!JSON.stringify(page.companions).includes("ES-1234"), "IDs are never sent back to the page");
  assert.equal(db.prepare("SELECT nationality n FROM guests WHERE id = (SELECT guest_id FROM reservations WHERE id = ?)").get(r.id).n, "Spanish");
});

test("public page: room preferences are limited to tags real rooms carry; connecting rooms need a free connected pair and are paired by auto-assign", async () => {
  const { db, s, d } = hotel({ std: 3, dlx: 2 }); setSetting(db, "online_booking_enabled", "1");
  const rooms = db.prepare("SELECT id, number, room_type_id FROM rooms ORDER BY number").all(); // 101-103 standard, 201-202 deluxe
  assert.deepEqual(publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" }).preference_options, [], "no tags: nothing to offer");
  setRoomFeatures(db, OWNER, rooms[0].id, "high_floor,quiet"); setRoomFeatures(db, OWNER, rooms[3].id, "sea_view");
  const av = publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" });
  assert.deepEqual(av.preference_options, ["high_floor", "quiet", "sea_view"]); assert.equal(av.can_connect, false);
  const base = { guest_name: "Fam Ily", email: "fam@example.com", check_in: "2030-03-10", check_out: "2030-03-12", accept_terms: true };
  setSetting(db, "online_hold_minutes", "0");
  await assert.rejects(publicBook(db, { ...base, room_type_id: s, prefs: ["jacuzzi"] }, "5.5.5.1"), /not available/);
  const one = await publicBook(db, { ...base, room_type_id: s, prefs: ["quiet", "high_floor"] }, "5.5.5.2");
  assert.equal(db.prepare("SELECT prefs p FROM reservations WHERE code = ?").get(one.code).p, "quiet,high_floor");
  // connecting
  await assert.rejects(publicBook(db, { ...base, guest_name: "Fam Two", email: "f2@example.com", rooms: [{ room_type_id: s }, { room_type_id: s }], family: true }, "5.5.5.3"), /Connecting rooms can only be asked/, "no connections set up: the option is refused, not silently ignored");
  assert.equal(code(() => createBooking(db, OWNER, { ...base, rooms: [{ room_type_id: s }, { room_type_id: s }], family: true })), "no_connecting");
  assert.throws(() => createBooking(db, OWNER, { ...base, rooms: [{ room_type_id: s }], family: true }), /two at a time/);
  connectRooms(db, OWNER, rooms[1].id, rooms[2].id); // 102 <-> 103 (both standard)
  connectRooms(db, OWNER, rooms[2].id, rooms[3].id); // 103 <-> 201 (standard + deluxe)
  assert.equal(publicAvailability(db, { from: "2030-03-10", to: "2030-03-12" }).can_connect, true);
  assert.equal(connectedPairFree(db, s, s, "2030-03-10", "2030-03-12"), true); assert.equal(connectedPairFree(db, d, d, "2030-03-10", "2030-03-12"), false);
  const fam = await publicBook(db, { ...base, guest_name: "Fam Three", email: "f3@example.com", rooms: [{ room_type_id: s }, { room_type_id: d }], family: true }, "5.5.5.4");
  assert.ok(fam.booking_ref); const both = db.prepare("SELECT prefs, booking_ref FROM reservations WHERE booking_ref = ?").all(fam.booking_ref);
  assert.equal(both.length, 2); assert.ok(both.every((x) => /family/.test(x.prefs) && /connecting/.test(x.prefs)));
  // a stay that holds 103 makes the (103, 201) pair unusable for those dates
  const blocker = createReservation(db, OWNER, { room_type_id: s, guest_name: "Blocker", check_in: "2030-03-10", check_out: "2030-03-12" });
  db.prepare("UPDATE reservations SET room_id = ? WHERE id = ?").run(rooms[2].id, blocker.id);
  assert.equal(connectedPairFree(db, s, d, "2030-03-10", "2030-03-12"), false);
  assert.equal(code(() => createBooking(db, OWNER, { ...base, guest_name: "Late Family", rooms: [{ room_type_id: s }, { room_type_id: d }], family: true })), "no_connecting");
  // auto-assign keeps the family together in connected rooms (103 now free again)
  db.prepare("UPDATE reservations SET room_id = NULL WHERE id = ?").run(blocker.id);
  db.prepare("UPDATE reservations SET status = 'cancelled' WHERE id = ?").run(blocker.id);
  setSetting(db, "business_date", "2030-03-10");
  const res = autoAssign(db, OWNER, { from: "2030-03-10", to: "2030-03-10" });
  const mine = res.assigned.filter((a) => both.length && db.prepare("SELECT booking_ref FROM reservations WHERE id = ?").get(a.id).booking_ref === fam.booking_ref);
  assert.equal(mine.length, 2); assert.deepEqual(mine.map((m) => m.room).sort(), ["103", "201"], "the only connected standard + deluxe pair");
  assert.ok(mine.every((m) => m.matched.includes("family")));
});
