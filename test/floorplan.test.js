import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openDb, setSetting } from "../src/db.js";
import { backfillFloors } from "../src/migrations.js";
import { createUser } from "../src/auth.js";
import { createReservation, checkIn, roomBoard, roomTypeAvailability, getReservation } from "../src/stays.js";
import { postCharge, postPayment } from "../src/billing.js";
import { bulkCreateRooms, createElement, createFloor, createRoom, deleteElement, deleteFloor, deleteRoomType, getPlan, quickLayout, removeRoom, restoreRoom, updateElement, updateFloor, updateRoom, updateRoomType } from "../src/floorplan.js";
import { summary } from "../src/reports.js";
import { generateHkTasks } from "../src/ops.js";
import { createApp } from "../src/server.js";

const D = "2030-05-06";
const U = { id: 1, role: "owner" };
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };
const msg = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };
function fresh() {
  const db = openDb(":memory:");
  setSetting(db, "business_date", D);
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Standard', 10000)").run().lastInsertRowid);
  const dlx = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Deluxe', 20000)").run().lastInsertRowid);
  return { db, std, dlx };
}
const book = (db, type, ci = D, co = "2030-05-08") => createReservation(db, U, { room_type_id: type, guest_name: "Guest", check_in: ci, check_out: co });

test("floors and rooms: auto-placement, overlap and bounds are enforced, numbers are unique", () => {
  const { db, std } = fresh();
  const f = createFloor(db, U, { name: "Ground floor", cols: 4, rows: 2 });
  assert.equal(code(() => createFloor(db, U, { name: "Ground floor" })), "conflict");
  const a = createRoom(db, U, { floor_id: f, room_type_id: std, number: "G1" });
  const b = createRoom(db, U, { floor_id: f, room_type_id: std, number: "G2" });
  assert.deepEqual([a.x, a.y, b.x, b.y], [0, 0, 1, 0]);
  assert.equal(code(() => createRoom(db, U, { floor_id: f, room_type_id: std, number: "G3", x: 1, y: 0 })), "overlap");
  assert.equal(code(() => createRoom(db, U, { floor_id: f, room_type_id: std, number: "G3", x: 4, y: 0 })), "out_of_bounds");
  assert.equal(code(() => createRoom(db, U, { floor_id: f, room_type_id: std, number: "G1" })), "conflict");
  const wide = createRoom(db, U, { floor_id: f, room_type_id: std, number: "Suite", x: 2, y: 0, w: 2, h: 2 });
  assert.equal(wide.x, 2);
  assert.equal(code(() => createRoom(db, U, { floor_id: f, room_type_id: std, number: "G9" })), null); // row 2, column 1 still free
  createRoom(db, U, { floor_id: f, room_type_id: std, number: "G10" });
  assert.equal(code(() => createRoom(db, U, { floor_id: f, room_type_id: std, number: "G11" })), "floor_full");
  assert.equal(code(() => createRoom(db, U, { floor_id: f, room_type_id: 999, number: "X" })), "not_found");
});

test("bulk and quick layout create everything or nothing", () => {
  const { db, std } = fresh();
  const f = createFloor(db, U, { name: "Floor 2", cols: 12, rows: 4 });
  assert.equal(bulkCreateRooms(db, U, { floor_id: f, room_type_id: std, from: 201, to: 210 }).created, 10);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM rooms").get().c, 10);
  assert.equal(code(() => bulkCreateRooms(db, U, { floor_id: f, room_type_id: std, from: 208, to: 214 })), "conflict"); // 208 exists
  assert.equal(db.prepare("SELECT COUNT(*) c FROM rooms").get().c, 10); // nothing half-created
  const { db: db2, std: s2 } = fresh();
  const q = quickLayout(db2, U, { floors: 3, rooms_per_floor: 6, room_type_id: s2, first_floor_name: "Ground" });
  assert.deepEqual(q, { floors: 3, rooms: 18 });
  const plan = getPlan(db2);
  assert.deepEqual(plan.floors.map((x) => x.name), ["Ground", "Floor 2", "Floor 3"]);
  assert.deepEqual(plan.floors[1].rooms.map((r) => r.number), ["201", "202", "203", "204", "205", "206"]);
  assert.equal(quickLayout(db2, U, { floors: 1, rooms_per_floor: 2, room_type_id: s2, numbering: "sequential" }).rooms, 2);
});

test("existing rooms without a floor are placed automatically (migration backfill)", () => {
  const { db, std } = fresh();
  for (const [n, fl] of [["101", "1"], ["102", "1"], ["201", "2"], ["X1", ""]]) db.prepare("INSERT INTO rooms (number, room_type_id, floor) VALUES (?, ?, ?)").run(n, std, fl);
  assert.equal(getPlan(db).unplaced.length, 4);
  assert.equal(backfillFloors(db), 4);
  assert.equal(backfillFloors(db), 0); // idempotent
  const plan = getPlan(db);
  assert.deepEqual(plan.floors.map((f) => f.name).sort(), ["1", "2", "Main floor"]);
  assert.equal(plan.unplaced.length, 0);
  assert.deepEqual(plan.floors.find((f) => f.name === "1").rooms.map((r) => [r.number, r.x, r.y]), [["101", 0, 0], ["102", 1, 0]]);
});

test("move, resize, rename: collisions refused, floor shrink guarded, spaces share the same rules", () => {
  const { db, std } = fresh();
  const f = createFloor(db, U, { name: "F1", cols: 6, rows: 3 });
  const a = createRoom(db, U, { floor_id: f, room_type_id: std, number: "1" }).id, b = createRoom(db, U, { floor_id: f, room_type_id: std, number: "2" }).id;
  updateRoom(db, U, a, { x: 4, y: 2 });
  assert.equal(code(() => updateRoom(db, U, b, { x: 4, y: 2 })), "overlap");
  assert.equal(msg(() => updateRoom(db, U, b, { w: 9 })), "Width and height must be between 1 and 8 cells");
  assert.equal(code(() => updateRoom(db, U, b, { number: "1" })), "conflict");
  assert.equal(updateRoom(db, U, b, { number: "2A", w: 2, h: 2 }).number, "2A");
  assert.equal(code(() => updateFloor(db, U, f, { cols: 4 })), "out_of_bounds"); // room "1" sits at column 5
  updateFloor(db, U, f, { name: "First floor", rows: 4 });
  assert.equal(db.prepare("SELECT floor FROM rooms WHERE id = ?").get(a).floor, "First floor");
  const e = createElement(db, U, { floor_id: f, kind: "corridor", label: "Hall", x: 0, y: 2, w: 4, h: 1 });
  assert.equal(code(() => createElement(db, U, { floor_id: f, kind: "stairs", x: 1, y: 2 })), "overlap");
  assert.equal(code(() => updateRoom(db, U, b, { x: 0, y: 2 })), "overlap");
  assert.equal(msg(() => createElement(db, U, { floor_id: f, kind: "swimming-pool", x: 5, y: 0 })), "kind must be one of corridor, stairs, lift, lobby, reception, restaurant, entrance, toilet, storage, other");
  updateElement(db, U, e.id, { w: 3 });
  assert.equal(code(() => deleteFloor(db, U, f)), "not_empty");
  deleteElement(db, U, e.id);
  const g = createFloor(db, U, { name: "Roof" });
  updateRoom(db, U, a, { floor_id: g });
  assert.equal(getPlan(db).floors.find((x) => x.id === g).rooms[0].number, "1");
  assert.equal(deleteFloor(db, U, createFloor(db, U, { name: "Empty" })).deleted, true);
});

test("changing a room's type is blocked while occupied and when it would oversell a night", () => {
  const { db, std, dlx } = fresh();
  const f = createFloor(db, U, { name: "F", cols: 6, rows: 3 });
  const r1 = createRoom(db, U, { floor_id: f, room_type_id: std, number: "1" }).id, r2 = createRoom(db, U, { floor_id: f, room_type_id: std, number: "2" }).id;
  createRoom(db, U, { floor_id: f, room_type_id: dlx, number: "3" });
  const b1 = book(db, std), b2 = book(db, std);
  checkIn(db, U, b1.id, r1);
  assert.equal(code(() => updateRoom(db, U, r1, { room_type_id: dlx })), "occupied");
  // two Standard bookings use both Standard rooms; turning a free one into Deluxe would oversell Standard
  assert.equal(code(() => updateRoom(db, U, r2, { room_type_id: dlx })), "would_oversell");
  assert.equal(db.prepare("SELECT room_type_id FROM rooms WHERE id = ?").get(r2).room_type_id, std); // rolled back
  const { db: db2, std: s2, dlx: d2 } = fresh();
  const f2 = createFloor(db2, U, { name: "F" });
  const q1 = createRoom(db2, U, { floor_id: f2, room_type_id: s2, number: "1" }).id; createRoom(db2, U, { floor_id: f2, room_type_id: s2, number: "2" });
  book(db2, s2);
  updateRoom(db2, U, q1, { room_type_id: d2 }); // one booking, two rooms: fine
  assert.equal(roomTypeAvailability(db2, s2, D, "2030-05-08").min_available, 0);
  assert.equal(roomTypeAvailability(db2, d2, D, "2030-05-08").min_available, 1);
});

test("removing rooms: a never-used room is deleted outright; an occupied room cannot be removed", () => {
  const { db, std } = fresh();
  const f = createFloor(db, U, { name: "F", cols: 6, rows: 2 });
  const a = createRoom(db, U, { floor_id: f, room_type_id: std, number: "1" }).id;
  const c = createRoom(db, U, { floor_id: f, room_type_id: std, number: "3" }).id;
  assert.deepEqual(removeRoom(db, U, c), { deleted: true });
  assert.equal(db.prepare("SELECT 1 FROM rooms WHERE id = ?").get(c), undefined);
  checkIn(db, U, book(db, std, D, "2030-05-07").id, a);
  assert.equal(code(() => removeRoom(db, U, a)), "occupied");
});

test("a used room that is removed keeps its history and is hidden everywhere it should be", () => {
  const { db, std } = fresh();
  const f = createFloor(db, U, { name: "F", cols: 6, rows: 2 });
  const a = createRoom(db, U, { floor_id: f, room_type_id: std, number: "1" }).id;
  createRoom(db, U, { floor_id: f, room_type_id: std, number: "2" });
  const s = book(db, std, D, "2030-05-07");
  checkIn(db, U, s.id, a);
  postCharge(db, U, { folio_id: s.folio_id, dept: "room", description: "Night", unit_amount: 100 });
  postPayment(db, U, { folio_id: s.folio_id, method: "cash", amount: 100 });
  db.prepare("UPDATE reservations SET status = 'checked_out' WHERE id = ?").run(s.id); // guest left
  const res = removeRoom(db, U, a);
  assert.equal(res.deactivated, true);
  assert.equal(db.prepare("SELECT active FROM rooms WHERE id = ?").get(a).active, 0);
  assert.equal(roomTypeAvailability(db, std, "2030-05-07", "2030-05-08").nights[0].total, 1);
  assert.deepEqual(roomBoard(db).map((r) => r.number), ["2"]);
  assert.equal(summary(db, "2030-05-07", "2030-05-07").room_nights_available, 1);
  assert.equal(generateHkTasks(db, U, D).created <= 1, true);
  assert.equal(getReservation(db, s.id).room_number, "1"); // history intact
  assert.equal(getPlan(db).removed.length, 1);
  assert.equal(code(() => updateRoom(db, U, a, { x: 3 })), "inactive");
  // a new booking for the only remaining room works, and a second one does not
  book(db, std, "2030-05-07", "2030-05-08");
  assert.equal(code(() => book(db, std, "2030-05-07", "2030-05-08")), "no_availability");
  assert.equal(code(() => removeRoom(db, U, a)), "inactive");
  // restore after the other booking: back in sale, same number, free cell chosen
  assert.equal(restoreRoom(db, U, a).id, a);
  assert.equal(roomTypeAvailability(db, std, "2030-05-07", "2030-05-08").nights[0].total, 2);
  assert.equal(getPlan(db).removed.length, 0);
});

test("removing a room that would leave nights oversold is refused and rolled back", () => {
  const { db, std } = fresh();
  const f = createFloor(db, U, { name: "F" });
  const a = createRoom(db, U, { floor_id: f, room_type_id: std, number: "1" }).id, b = createRoom(db, U, { floor_id: f, room_type_id: std, number: "2" }).id;
  const s1 = book(db, std, D, "2030-05-07"), s2 = book(db, std, D, "2030-05-07");
  checkIn(db, U, s1.id, a); checkIn(db, U, s2.id, b);
  db.prepare("UPDATE reservations SET status = 'checked_out' WHERE id IN (?, ?)").run(s1.id, s2.id);
  book(db, std, "2030-05-07", "2030-05-09"); book(db, std, "2030-05-07", "2030-05-09");
  assert.equal(code(() => removeRoom(db, U, a)), "would_oversell");
  assert.equal(db.prepare("SELECT active FROM rooms WHERE id = ?").get(a).active, 1);
});

test("room types: edit, colour validation, delete only when unused", () => {
  const { db, std, dlx } = fresh();
  const f = createFloor(db, U, { name: "F" });
  createRoom(db, U, { floor_id: f, room_type_id: std, number: "1" });
  assert.equal(updateRoomType(db, U, std, { name: "Classic", color: "#3b5b92", base_rate: 12000 }).name, "Classic");
  assert.equal(msg(() => updateRoomType(db, U, std, { color: "blue" })), "color must look like #1f6f5c");
  assert.equal(code(() => updateRoomType(db, U, dlx, { name: "Classic" })), "conflict");
  assert.equal(code(() => deleteRoomType(db, U, std)), "in_use");
  assert.equal(deleteRoomType(db, U, dlx).deleted, true);
  assert.equal(getPlan(db).types.find((t) => t.id === std).color, "#3b5b92");
});

test("HTTP: only setup roles edit the plan; everyone with room access can read it; legacy add-room endpoint uses the same rules", async () => {
  const { db, std } = fresh();
  createUser(db, { username: "boss", name: "Boss", role: "owner", password: "correct-horse-1" });
  createUser(db, { username: "clerk", name: "Clerk", role: "front_desk", password: "correct-horse-2" });
  const server = createServer(createApp(db)).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = "GET", body, cookie } = {}) => {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(cookie && { cookie }), ...(method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) } });
    return { res, json: await res.json().catch(() => null) };
  };
  const login = async (u, p) => (await call("/api/login", { method: "POST", body: { username: u, password: p } })).res.headers.get("set-cookie").split(";")[0];
  try {
    const boss = await login("boss", "correct-horse-1"), clerk = await login("clerk", "correct-horse-2");
    assert.equal((await call("/api/floors", { method: "POST", cookie: clerk, body: { name: "X" } })).res.status, 403);
    const fl = (await call("/api/floors", { method: "POST", cookie: boss, body: { name: "Ground", cols: 6, rows: 3 } })).json;
    const room = (await call("/api/floor-plan/rooms", { method: "POST", cookie: boss, body: { floor_id: fl.id, room_type_id: std, number: "101" } })).json;
    assert.equal(room.x, 0);
    const legacy = (await call("/api/rooms", { method: "POST", cookie: boss, body: { number: "102", room_type_id: std, floor: "Ground" } })).json;
    assert.equal(legacy.floor_id, fl.id); assert.equal(legacy.x, 1);
    assert.equal((await call("/api/rooms", { method: "POST", cookie: boss, body: { number: "201", room_type_id: std, floor: "Second" } })).json.floor_id > fl.id, true); // floor created on the fly
    const bad = await call(`/api/floor-plan/rooms/${room.id}`, { method: "PATCH", cookie: boss, body: { x: 1, y: 0 } });
    assert.equal(bad.res.status, 409); assert.equal(bad.json.code, "overlap");
    const plan = await call("/api/floor-plan", { cookie: clerk });
    assert.equal(plan.res.status, 200); assert.equal(plan.json.floors.length, 2); assert.equal(plan.json.floors[0].rooms[0].state, "vacant");
    assert.equal((await call(`/api/floor-plan/rooms/${room.id}`, { method: "DELETE", cookie: clerk })).res.status, 403);
    assert.equal((await call(`/api/floor-plan/rooms/${room.id}`, { method: "DELETE", cookie: boss })).json.deleted, true);
  } finally { server.close(); }
});
