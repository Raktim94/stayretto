// Housekeeping tasks, maintenance work orders and lost and found.
import { AppError, audit, businessDate, int, need, tx } from "./db.js";
import { setOutOfOrder, setHousekeeping } from "./stays.js";

/** Create today's cleaning list: departures (and dirty vacant rooms) get a departure clean; occupied rooms get a stayover clean unless DND. */
export function generateHkTasks(db, user, date = businessDate(db)) {
  return tx(db, () => {
    const rooms = db.prepare(
      `SELECT rm.id, rm.number, rm.hk_status, rm.dnd,
         (SELECT r.check_out FROM reservations r WHERE r.room_id = rm.id AND r.status = 'checked_in') departs
       FROM rooms rm WHERE rm.active = 1`).all();
    const ins = db.prepare("INSERT OR IGNORE INTO hk_tasks (room_id, task_date, type) VALUES (?, ?, ?)");
    let created = 0;
    for (const r of rooms) {
      let type = null;
      if (r.departs && r.departs <= date) type = "departure";
      else if (r.departs) type = r.dnd ? null : "stayover";
      else if (r.hk_status === "dirty") type = "departure";
      if (type && ins.run(r.id, date, type).changes) created++;
    }
    audit(db, user?.id, "hk.generate", "hk_task", date, { created });
    return { date, created };
  });
}

export function listHkTasks(db, { date = businessDate(db), employee_id } = {}) {
  return db.prepare(
    `SELECT t.*, rm.number room, rm.floor, e.name assignee FROM hk_tasks t JOIN rooms rm ON rm.id = t.room_id LEFT JOIN employees e ON e.id = t.assigned_to
     WHERE t.task_date = ? AND (? IS NULL OR t.assigned_to = ?) ORDER BY rm.floor, rm.number`).all(date, employee_id ?? null, employee_id ?? null);
}

export function assignHkTasks(db, user, taskIds, employeeId) {
  return tx(db, () => {
    need(db.prepare("SELECT 1 FROM employees WHERE id = ? AND active = 1").get(employeeId), "Employee not found", 404, "not_found");
    need(Array.isArray(taskIds) && taskIds.length, "task_ids is required");
    const up = db.prepare("UPDATE hk_tasks SET assigned_to = ? WHERE id = ? AND status != 'done'");
    let n = 0;
    for (const id of taskIds) n += up.run(employeeId, id).changes;
    audit(db, user?.id, "hk.assign", "hk_task", taskIds.join(","), { employeeId });
    return { assigned: n };
  });
}

export function updateHkTask(db, user, id, { status, notes }) {
  return tx(db, () => {
    const t = db.prepare("SELECT * FROM hk_tasks WHERE id = ?").get(id);
    need(t, "Task not found", 404, "not_found");
    need(["pending", "in_progress", "done"].includes(status), "status: pending | in_progress | done");
    db.prepare("UPDATE hk_tasks SET status = ?, notes = COALESCE(?, notes), completed_at = ? WHERE id = ?").run(status, notes ?? null, status === "done" ? new Date().toISOString() : null, id);
    if (status === "done" && t.type === "departure") setHousekeeping(db, user, t.room_id, "clean");
    if (status === "done" && t.type === "inspect") setHousekeeping(db, user, t.room_id, "inspected");
    return { id, status };
  });
}

export function setDnd(db, user, roomId, on) {
  const info = db.prepare("UPDATE rooms SET dnd = ? WHERE id = ?").run(on ? 1 : 0, roomId);
  need(info.changes === 1, "Room not found", 404, "not_found");
  audit(db, user?.id, "room.dnd", "room", roomId, on);
}

// ---- maintenance ----
export function createWorkOrder(db, user, b) {
  return tx(db, () => {
    need(typeof b.title === "string" && b.title.trim(), "title is required");
    if (b.room_id) need(db.prepare("SELECT 1 FROM rooms WHERE id = ?").get(b.room_id), "Room not found", 404, "not_found");
    const id = Number(db.prepare("INSERT INTO work_orders (room_id, location, title, details, priority, assigned_to, blocks_room, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(b.room_id ?? null, b.location ?? "", b.title.trim(), b.details ?? "", b.priority ?? "normal", b.assigned_to ?? null, b.blocks_room ? 1 : 0, user?.id ?? null, new Date().toISOString()).lastInsertRowid);
    if (b.blocks_room) {
      need(b.room_id, "blocks_room needs a room_id");
      setOutOfOrder(db, user, b.room_id, { from: businessDate(db), to: null, reason: `Work order #${id}: ${b.title.trim()}` });
    }
    audit(db, user?.id, "work_order.create", "work_order", id);
    return id;
  });
}

export function updateWorkOrder(db, user, id, { status, assigned_to }) {
  return tx(db, () => {
    const w = db.prepare("SELECT * FROM work_orders WHERE id = ?").get(id);
    need(w, "Work order not found", 404, "not_found");
    if (status) {
      need(["open", "in_progress", "done", "cancelled"].includes(status), "Invalid status");
      const closing = status === "done" || status === "cancelled";
      db.prepare("UPDATE work_orders SET status = ?, closed_at = ? WHERE id = ?").run(status, closing ? new Date().toISOString() : null, id);
      if (closing && w.blocks_room && w.room_id) setOutOfOrder(db, user, w.room_id, { from: null });
    }
    if (assigned_to !== undefined) db.prepare("UPDATE work_orders SET assigned_to = ? WHERE id = ?").run(assigned_to, id);
    audit(db, user?.id, "work_order.update", "work_order", id, { status, assigned_to });
    return db.prepare("SELECT * FROM work_orders WHERE id = ?").get(id);
  });
}

export function listWorkOrders(db, status) {
  return db.prepare(
    `SELECT w.*, rm.number room, e.name assignee FROM work_orders w LEFT JOIN rooms rm ON rm.id = w.room_id LEFT JOIN employees e ON e.id = w.assigned_to
     WHERE (? IS NULL OR w.status = ?) ORDER BY CASE w.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, w.id DESC LIMIT 200`).all(status ?? null, status ?? null);
}

// ---- lost and found ----
export function logLostFound(db, user, b) {
  need(typeof b.description === "string" && b.description.trim(), "description is required");
  let reservationId = b.reservation_id ?? null;
  if (!reservationId && b.room_id) {
    // link to whoever last stayed in the room, so the front desk is alerted when they are contacted
    reservationId = db.prepare("SELECT id FROM reservations WHERE room_id = ? AND status IN ('checked_in','checked_out') ORDER BY check_out DESC, id DESC LIMIT 1").get(b.room_id)?.id ?? null;
  }
  const id = Number(db.prepare("INSERT INTO lost_found (description, found_on, found_where, room_id, reservation_id, created_by) VALUES (?, ?, ?, ?, ?, ?)")
    .run(b.description.trim(), businessDate(db), b.found_where ?? "", b.room_id ?? null, reservationId, user?.id ?? null).lastInsertRowid);
  audit(db, user?.id, "lost_found.log", "lost_found", id);
  return { id, reservation_id: reservationId };
}
export function updateLostFound(db, user, id, { status, handled_note = "" }) {
  need(["stored", "returned", "disposed"].includes(status), "status: stored | returned | disposed");
  const info = db.prepare("UPDATE lost_found SET status = ?, handled_note = ? WHERE id = ?").run(status, String(handled_note).slice(0, 300), id);
  need(info.changes === 1, "Item not found", 404, "not_found");
  audit(db, user?.id, "lost_found.update", "lost_found", id, status);
}
export function listLostFound(db) {
  return db.prepare(
    `SELECT l.*, rm.number room, g.name guest_name, r.code FROM lost_found l LEFT JOIN rooms rm ON rm.id = l.room_id
     LEFT JOIN reservations r ON r.id = l.reservation_id LEFT JOIN guests g ON g.id = r.guest_id ORDER BY l.id DESC LIMIT 200`).all();
}

export { AppError, int };
