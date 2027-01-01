// Floor plans: the owner chooses floors, where each room sits, what type it is, and which non-room spaces exist.
// Rules that keep the hotel's books correct while the layout changes:
//  - rooms and spaces never overlap and always stay inside their floor's grid;
//  - a room cannot be removed or changed to another type while a guest is in it;
//  - a change that would leave any night over-sold (more bookings than rooms of that type) is refused;
//  - a room with history (reservations, tasks, work orders, moves, found items) is deactivated, never erased.
import { AppError, audit, businessDate, int, need, tx } from "./db.js";
import { roomTypeAvailability, roomBoard } from "./stays.js";

const KINDS = ["corridor", "stairs", "lift", "lobby", "reception", "restaurant", "entrance", "toilet", "storage", "other"];
export const PALETTE = ["#1f6f5c", "#8a5a00", "#3b5b92", "#7b3f61", "#5b6b2e", "#a4332a", "#2f6f8f", "#6b5b95"];

const name = (v, label, max = 40) => { need(typeof v === "string" && v.trim() && v.trim().length <= max, `${label} is required (up to ${max} characters)`); return v.trim(); };

function floorOrThrow(db, id) {
  const f = db.prepare("SELECT * FROM floors WHERE id = ?").get(id);
  need(f, "Floor not found", 404, "not_found");
  return f;
}

/** Cells taken on a floor by active rooms and elements, optionally ignoring one item being moved. */
function taken(db, floorId, ignore = {}) {
  const cells = new Map();
  const mark = (x, y, w, h, who) => { for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) cells.set(`${x + i},${y + j}`, who); };
  for (const r of db.prepare("SELECT id, number, plan_x x, plan_y y, plan_w w, plan_h h FROM rooms WHERE floor_id = ? AND active = 1").all(floorId))
    if (ignore.room !== r.id) mark(r.x, r.y, r.w, r.h, `room ${r.number}`);
  for (const e of db.prepare("SELECT id, kind, label, plan_x x, plan_y y, plan_w w, plan_h h FROM floor_elements WHERE floor_id = ?").all(floorId))
    if (ignore.element !== e.id) mark(e.x, e.y, e.w, e.h, e.label || e.kind);
  return cells;
}

function checkPlacement(db, floor, { x, y, w, h }, ignore = {}) {
  need(Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(w) && Number.isInteger(h), "Position and size must be whole numbers");
  need(w >= 1 && h >= 1 && w <= 8 && h <= 8, "Width and height must be between 1 and 8 cells");
  need(x >= 0 && y >= 0 && x + w <= floor.cols && y + h <= floor.rows, `That does not fit on ${floor.name} (${floor.cols} columns by ${floor.rows} rows)`, 400, "out_of_bounds");
  const cells = taken(db, floor.id, ignore);
  for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) {
    const who = cells.get(`${x + i},${y + j}`);
    if (who) throw new AppError(`Column ${x + i + 1}, row ${y + j + 1} is already used by ${who}`, 409, "overlap");
  }
}

function firstFree(db, floor, w = 1, h = 1, ignore = {}) {
  const cells = taken(db, floor.id, ignore);
  for (let y = 0; y + h <= floor.rows; y++) for (let x = 0; x + w <= floor.cols; x++) {
    let ok = true;
    for (let i = 0; i < w && ok; i++) for (let j = 0; j < h && ok; j++) if (cells.has(`${x + i},${y + j}`)) ok = false;
    if (ok) return { x, y };
  }
  throw new AppError(`${floor.name} has no free space left. Make the floor bigger first.`, 409, "floor_full");
}

/** Throws if any future night would have more bookings than active, in-service rooms of this type. */
export function assertNotOversold(db, roomTypeId) {
  const today = businessDate(db);
  const last = db.prepare("SELECT MAX(check_out) d FROM reservations WHERE room_type_id = ? AND status IN ('reserved','checked_in')").get(roomTypeId).d;
  if (!last || last <= today) return;
  const type = db.prepare("SELECT name FROM room_types WHERE id = ?").get(roomTypeId);
  const nights = roomTypeAvailability(db, roomTypeId, today, last, 0, { holds: false }).nights;
  const bad = nights.find((n) => n.margin < 0);
  if (bad) throw new AppError(`This would leave ${type.name} oversold on ${bad.date} (${-bad.margin} more booking${bad.margin < -1 ? "s" : ""} than rooms). Move or cancel those bookings first.`, 409, "would_oversell");
}

function syncFloorLabel(db, roomId, floorId) {
  db.prepare("UPDATE rooms SET floor = (SELECT name FROM floors WHERE id = ?) WHERE id = ?").run(floorId, roomId);
}

// ---------------------------------------------------------------------------------------------- floors
export function createFloor(db, user, { name: n, cols = 12, rows = 8 }) {
  const id = (() => {
    try {
      const order = db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 o FROM floors").get().o;
      return Number(db.prepare("INSERT INTO floors (name, sort_order, cols, rows) VALUES (?, ?, ?, ?)").run(name(n, "Floor name"), order, int(cols, "cols", { min: 2, max: 40 }), int(rows, "rows", { min: 2, max: 40 })).lastInsertRowid);
    } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("A floor with that name already exists", 409, "conflict"); throw e; }
  })();
  audit(db, user?.id, "floor.create", "floor", id, { name: n });
  return id;
}

export function updateFloor(db, user, id, b) {
  return tx(db, () => {
    const f = floorOrThrow(db, id);
    const next = { name: b.name === undefined ? f.name : name(b.name, "Floor name"), cols: b.cols === undefined ? f.cols : int(b.cols, "cols", { min: 2, max: 40 }),
      rows: b.rows === undefined ? f.rows : int(b.rows, "rows", { min: 2, max: 40 }), sort_order: b.sort_order === undefined ? f.sort_order : int(b.sort_order, "sort_order") };
    for (const it of [...db.prepare("SELECT number label, plan_x x, plan_y y, plan_w w, plan_h h FROM rooms WHERE floor_id = ? AND active = 1").all(id), ...db.prepare("SELECT COALESCE(NULLIF(label, ''), kind) label, plan_x x, plan_y y, plan_w w, plan_h h FROM floor_elements WHERE floor_id = ?").all(id)])
      need(it.x + it.w <= next.cols && it.y + it.h <= next.rows, `${it.label} would fall outside the smaller grid. Move it first.`, 409, "out_of_bounds");
    try { db.prepare("UPDATE floors SET name = ?, cols = ?, rows = ?, sort_order = ? WHERE id = ?").run(next.name, next.cols, next.rows, next.sort_order, id); }
    catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("A floor with that name already exists", 409, "conflict"); throw e; }
    db.prepare("UPDATE rooms SET floor = ? WHERE floor_id = ?").run(next.name, id);
    audit(db, user?.id, "floor.update", "floor", id, b);
    return { id, ...next };
  });
}

export function deleteFloor(db, user, id) {
  return tx(db, () => {
    floorOrThrow(db, id);
    need(!db.prepare("SELECT 1 FROM rooms WHERE floor_id = ?").get(id), "This floor still has rooms (including removed ones). Move them to another floor first.", 409, "not_empty");
    db.prepare("DELETE FROM floor_elements WHERE floor_id = ?").run(id);
    db.prepare("DELETE FROM floors WHERE id = ?").run(id);
    audit(db, user?.id, "floor.delete", "floor", id);
    return { deleted: true };
  });
}

// ---------------------------------------------------------------------------------------------- rooms
function typeOrThrow(db, id) {
  const t = db.prepare("SELECT * FROM room_types WHERE id = ?").get(id);
  need(t, "Room type not found", 404, "not_found");
  return t;
}

export function createRoom(db, user, b) {
  return tx(db, () => {
    typeOrThrow(db, b.room_type_id);
    // convenience for older callers: a floor given by name is created on the fly
    let floorId = b.floor_id;
    if (!floorId) {
      const label = typeof b.floor === "string" && b.floor.trim() ? b.floor.trim() : null;
      const existing = label ? db.prepare("SELECT id FROM floors WHERE name = ?").get(label) : db.prepare("SELECT id FROM floors ORDER BY sort_order, id LIMIT 1").get();
      floorId = existing?.id ?? createFloor(db, user, { name: label ?? "Main floor" });
    }
    const floor = floorOrThrow(db, floorId);
    const w = b.w ?? 1, h = b.h ?? 1;
    const pos = Number.isInteger(b.x) && Number.isInteger(b.y) ? { x: b.x, y: b.y } : firstFree(db, floor, w, h);
    checkPlacement(db, floor, { ...pos, w, h });
    let id;
    try {
      id = Number(db.prepare("INSERT INTO rooms (number, room_type_id, floor, floor_id, plan_x, plan_y, plan_w, plan_h, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(name(String(b.number ?? ""), "Room number", 20), b.room_type_id, floor.name, floor.id, pos.x, pos.y, w, h, String(b.notes ?? "").slice(0, 300)).lastInsertRowid);
    } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError(`Room number ${b.number} is already used (rooms keep their number even after removal)`, 409, "conflict"); throw e; }
    audit(db, user?.id, "room.create", "room", id, { number: b.number, floor: floor.name });
    return { id, floor_id: floor.id, x: pos.x, y: pos.y };
  });
}

/** Add a run of rooms, for example 201 to 212 on floor 2. All or nothing. */
export function bulkCreateRooms(db, user, { floor_id, room_type_id, from, to, prefix = "", per_row }) {
  return tx(db, () => {
    const a = int(from, "from", { min: 0 }), z = int(to, "to", { min: 0 });
    need(z >= a && z - a < 200, "Add between 1 and 200 rooms at a time");
    const floor = floorOrThrow(db, floor_id); typeOrThrow(db, room_type_id);
    const made = [];
    for (let n = a; n <= z; n++) {
      const pos = firstFree(db, floor);
      const r = createRoom(db, user, { floor_id: floor.id, room_type_id, number: `${prefix}${n}`, x: pos.x, y: pos.y });
      made.push(r.id);
    }
    void per_row;
    return { created: made.length, ids: made };
  });
}

/** Build a whole hotel in one step: N floors, M rooms each, numbered 101.. or sequentially. */
export function quickLayout(db, user, { floors, rooms_per_floor, room_type_id, numbering = "floor_hundreds", first_floor_name }) {
  return tx(db, () => {
    const nf = int(floors, "floors", { min: 1, max: 40 }), per = int(rooms_per_floor, "rooms_per_floor", { min: 1, max: 100 });
    need(["floor_hundreds", "sequential"].includes(numbering), "numbering: floor_hundreds | sequential");
    typeOrThrow(db, room_type_id);
    let seq = 1, count = 0;
    for (let f = 0; f < nf; f++) {
      const label = f === 0 && first_floor_name ? name(first_floor_name, "First floor name") : `Floor ${f + 1}`;
      const cols = Math.min(40, Math.max(12, per + 2)), rows = 8;
      const floorId = db.prepare("SELECT id FROM floors WHERE name = ?").get(label)?.id ?? createFloor(db, user, { name: label, cols, rows });
      for (let i = 1; i <= per; i++) {
        const number = numbering === "sequential" ? String(seq++) : String((f + 1) * 100 + i);
        createRoom(db, user, { floor_id: floorId, room_type_id, number });
        count++;
      }
    }
    audit(db, user?.id, "floor.quick_layout", "floor", "", { floors: nf, rooms_per_floor: per });
    return { floors: nf, rooms: count };
  });
}

export function updateRoom(db, user, id, b) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
    need(r, "Room not found", 404, "not_found");
    need(r.active, "This room has been removed. Restore it first.", 409, "inactive");
    const occupied = db.prepare("SELECT code FROM reservations WHERE room_id = ? AND status = 'checked_in'").get(id);
    const typeChanged = b.room_type_id !== undefined && b.room_type_id !== r.room_type_id;
    if (typeChanged) { typeOrThrow(db, b.room_type_id); need(!occupied, `Room ${r.number} is occupied by ${occupied?.code}. Change its type after the guest leaves.`, 409, "occupied"); }
    const floorId = b.floor_id ?? r.floor_id;
    const floor = floorOrThrow(db, floorId);
    const movedFloor = floorId !== r.floor_id;
    const w = b.w ?? r.plan_w, h = b.h ?? r.plan_h;
    let x = b.x ?? (movedFloor ? undefined : r.plan_x), y = b.y ?? (movedFloor ? undefined : r.plan_y);
    if (x === undefined || y === undefined) ({ x, y } = firstFree(db, floor, w, h, { room: id }));
    checkPlacement(db, floor, { x, y, w, h }, { room: id });
    const number = b.number === undefined ? r.number : name(String(b.number), "Room number", 20);
    try {
      db.prepare("UPDATE rooms SET number = ?, room_type_id = ?, floor_id = ?, floor = ?, plan_x = ?, plan_y = ?, plan_w = ?, plan_h = ?, notes = ? WHERE id = ?")
        .run(number, b.room_type_id ?? r.room_type_id, floor.id, floor.name, x, y, w, h, b.notes === undefined ? r.notes : String(b.notes).slice(0, 300), id);
    } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError(`Room number ${number} is already used`, 409, "conflict"); throw e; }
    if (typeChanged) { assertNotOversold(db, r.room_type_id); assertNotOversold(db, b.room_type_id); }
    audit(db, user?.id, "room.update", "room", id, b);
    return { id, number, floor_id: floor.id, x, y, w, h, room_type_id: b.room_type_id ?? r.room_type_id };
  });
}

/** Delete a room that has never been used; otherwise take it out of the hotel (history is kept). */
export function removeRoom(db, user, id) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
    need(r, "Room not found", 404, "not_found");
    need(r.active, "This room is already removed", 409, "inactive");
    const occupied = db.prepare("SELECT code FROM reservations WHERE room_id = ? AND status = 'checked_in'").get(id);
    need(!occupied, `Room ${r.number} is occupied by ${occupied?.code}. Check the guest out or move them first.`, 409, "occupied");
    const used = [["reservations", "room_id"], ["hk_tasks", "room_id"], ["work_orders", "room_id"], ["lost_found", "room_id"], ["room_moves", "from_room_id"], ["room_moves", "to_room_id"]]
      .some(([t, c]) => db.prepare(`SELECT 1 FROM ${t} WHERE ${c} = ? LIMIT 1`).get(id));
    if (used) db.prepare("UPDATE rooms SET active = 0, ooo_from = NULL, ooo_to = NULL, ooo_reason = NULL WHERE id = ?").run(id);
    else db.prepare("DELETE FROM rooms WHERE id = ?").run(id);
    assertNotOversold(db, r.room_type_id);
    audit(db, user?.id, "room.remove", "room", id, { number: r.number, deleted: !used });
    return used ? { deactivated: true, note: "The room has history, so it was taken out of the hotel and can be restored." } : { deleted: true };
  });
}

export function restoreRoom(db, user, id) {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
    need(r && !r.active, "Room not found or already active", 404, "not_found");
    const floor = r.floor_id ? floorOrThrow(db, r.floor_id) : floorOrThrow(db, db.prepare("SELECT id FROM floors ORDER BY sort_order, id LIMIT 1").get()?.id);
    let pos = { x: r.plan_x, y: r.plan_y };
    try { checkPlacement(db, floor, { ...pos, w: r.plan_w, h: r.plan_h }, { room: id }); } catch { pos = firstFree(db, floor, r.plan_w, r.plan_h, { room: id }); }
    db.prepare("UPDATE rooms SET active = 1, floor_id = ?, floor = ?, plan_x = ?, plan_y = ? WHERE id = ?").run(floor.id, floor.name, pos.x, pos.y, id);
    audit(db, user?.id, "room.restore", "room", id);
    return { id, x: pos.x, y: pos.y };
  });
}

// ---------------------------------------------------------------------------------------------- spaces (corridors, stairs, lift, restaurant ...)
export function createElement(db, user, b) {
  return tx(db, () => {
    const floor = floorOrThrow(db, b.floor_id);
    need(KINDS.includes(b.kind), `kind must be one of ${KINDS.join(", ")}`);
    const w = b.w ?? 1, h = b.h ?? 1;
    const pos = Number.isInteger(b.x) && Number.isInteger(b.y) ? { x: b.x, y: b.y } : firstFree(db, floor, w, h);
    checkPlacement(db, floor, { ...pos, w, h });
    const id = Number(db.prepare("INSERT INTO floor_elements (floor_id, kind, label, plan_x, plan_y, plan_w, plan_h) VALUES (?, ?, ?, ?, ?, ?, ?)").run(floor.id, b.kind, String(b.label ?? "").slice(0, 30), pos.x, pos.y, w, h).lastInsertRowid);
    audit(db, user?.id, "floor_element.create", "floor_element", id, b);
    return { id, x: pos.x, y: pos.y };
  });
}

export function updateElement(db, user, id, b) {
  return tx(db, () => {
    const e = db.prepare("SELECT * FROM floor_elements WHERE id = ?").get(id);
    need(e, "Space not found", 404, "not_found");
    const floor = floorOrThrow(db, b.floor_id ?? e.floor_id);
    const w = b.w ?? e.plan_w, h = b.h ?? e.plan_h;
    let x = b.x ?? (floor.id === e.floor_id ? e.plan_x : undefined), y = b.y ?? (floor.id === e.floor_id ? e.plan_y : undefined);
    if (x === undefined || y === undefined) ({ x, y } = firstFree(db, floor, w, h, { element: id }));
    checkPlacement(db, floor, { x, y, w, h }, { element: id });
    if (b.kind !== undefined) need(KINDS.includes(b.kind), `kind must be one of ${KINDS.join(", ")}`);
    db.prepare("UPDATE floor_elements SET floor_id = ?, kind = ?, label = ?, plan_x = ?, plan_y = ?, plan_w = ?, plan_h = ? WHERE id = ?")
      .run(floor.id, b.kind ?? e.kind, b.label === undefined ? e.label : String(b.label).slice(0, 30), x, y, w, h, id);
    audit(db, user?.id, "floor_element.update", "floor_element", id, b);
    return { id, x, y, w, h };
  });
}

export function deleteElement(db, user, id) {
  const info = db.prepare("DELETE FROM floor_elements WHERE id = ?").run(id);
  need(info.changes === 1, "Space not found", 404, "not_found");
  audit(db, user?.id, "floor_element.delete", "floor_element", id);
  return { deleted: true };
}

// ---------------------------------------------------------------------------------------------- room types
export function updateRoomType(db, user, id, b) {
  return tx(db, () => {
    const t = typeOrThrow(db, id);
    const next = { name: b.name === undefined ? t.name : name(b.name, "Name", 60), base_rate: b.base_rate === undefined ? t.base_rate : int(b.base_rate, "base_rate"),
      max_adults: b.max_adults === undefined ? t.max_adults : int(b.max_adults, "max_adults", { min: 1, max: 20 }), max_children: b.max_children === undefined ? t.max_children : int(b.max_children, "max_children", { max: 20 }),
      included_adults: b.included_adults === undefined ? t.included_adults : int(b.included_adults, "included_adults", { max: 20 }), included_children: b.included_children === undefined ? t.included_children : int(b.included_children, "included_children", { max: 20 }),
      extra_adult_rate: b.extra_adult_rate === undefined ? t.extra_adult_rate : int(b.extra_adult_rate, "extra_adult_rate"), extra_child_rate: b.extra_child_rate === undefined ? t.extra_child_rate : int(b.extra_child_rate, "extra_child_rate"),
      description: b.description === undefined ? t.description : String(b.description).slice(0, 300), color: b.color === undefined ? t.color : String(b.color) };
    need(next.color === "" || /^#[0-9a-fA-F]{6}$/.test(next.color), "color must look like #1f6f5c");
    try { db.prepare("UPDATE room_types SET included_adults = ?, included_children = ?, extra_adult_rate = ?, extra_child_rate = ? WHERE id = ?").run(next.included_adults, next.included_children, next.extra_adult_rate, next.extra_child_rate, id);
      db.prepare("UPDATE room_types SET name = ?, base_rate = ?, max_adults = ?, max_children = ?, description = ?, color = ? WHERE id = ?").run(next.name, next.base_rate, next.max_adults, next.max_children, next.description, next.color, id); }
    catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("A room type with that name already exists", 409, "conflict"); throw e; }
    audit(db, user?.id, "room_type.update", "room_type", id, b);
    return { id, ...next };
  });
}

export function deleteRoomType(db, user, id) {
  return tx(db, () => {
    typeOrThrow(db, id);
    const used = [["rooms", "room_type_id"], ["reservations", "room_type_id"], ["rate_rules", "room_type_id"], ["restrictions", "room_type_id"], ["external_blocks", "room_type_id"], ["ical_feeds", "room_type_id"]].find(([t, c]) => db.prepare(`SELECT 1 FROM ${t} WHERE ${c} = ? LIMIT 1`).get(id));
    need(!used, `This room type is still used by ${used?.[0].replace("_", " ")}. Move those first, or rename the type instead.`, 409, "in_use");
    db.prepare("DELETE FROM room_types WHERE id = ?").run(id);
    audit(db, user?.id, "room_type.delete", "room_type", id);
    return { deleted: true };
  });
}

// ---------------------------------------------------------------------------------------------- read
/** Everything the editor and the live map need: floors, placed rooms with their state, spaces, unplaced and removed rooms. */
export function getPlan(db) {
  const types = db.prepare("SELECT * FROM room_types ORDER BY base_rate, id").all().map((t, i) => ({ ...t, color: t.color || PALETTE[i % PALETTE.length] }));
  const colour = new Map(types.map((t) => [t.id, t.color]));
  const board = new Map(roomBoard(db).map((r) => [r.id, r]));
  const floors = db.prepare("SELECT * FROM floors ORDER BY sort_order, id").all().map((f) => ({
    ...f,
    rooms: db.prepare("SELECT * FROM rooms WHERE floor_id = ? AND active = 1 ORDER BY plan_y, plan_x").all(f.id).map((r) => {
      const b = board.get(r.id);
      return { id: r.id, number: r.number, room_type_id: r.room_type_id, room_type: b?.room_type, color: colour.get(r.room_type_id), x: r.plan_x, y: r.plan_y, w: r.plan_w, h: r.plan_h, notes: r.notes,
        state: b?.state, hk_status: r.hk_status, dnd: !!r.dnd, occupant: b?.occupant ?? null, departs: b?.departs ?? null, ooo_reason: r.ooo_reason };
    }),
    elements: db.prepare("SELECT id, kind, label, plan_x x, plan_y y, plan_w w, plan_h h FROM floor_elements WHERE floor_id = ? ORDER BY id").all(f.id),
  }));
  const unplaced = db.prepare("SELECT id, number, room_type_id FROM rooms WHERE floor_id IS NULL AND active = 1 ORDER BY number").all();
  const removed = db.prepare("SELECT id, number, room_type_id, floor FROM rooms WHERE active = 0 ORDER BY number").all();
  return { types, floors, unplaced, removed, kinds: KINDS };
}
