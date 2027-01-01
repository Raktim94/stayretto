// Group blocks (#18): weddings, tours, conferences. A block holds rooms of a type for the group's dates until the cut-off date; members
// are ordinary reservations (group_id) at the block rate, imported from a rooming list. Unpicked rooms return to sale after the cut-off
// (that rule lives in roomTypeAvailability). Room nights can be routed to a master folio billed to the group.
import { AppError, addDays, audit, businessDate, eachNight, int, isDate, need, nextCounter, tx } from "./db.js";
import { cancelReservation, createReservation, modifyReservation, roomTypeAvailability } from "./stays.js";
import { createFolio, folioBalance, postCharge } from "./billing.js";
import { queueGroupMessage } from "./messages.js";
import { fmt } from "./docs.js";
import { readXlsx } from "./xlsx.js";
import { updateGuest } from "./guests.js";

const ACTIVE = "('reserved','checked_in')";

/** Minimal CSV reader: commas, double quotes, CRLF. Returns rows of strings. */
export function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  const s = String(text ?? "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && s[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.some((c) => c.trim() !== "")) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell); if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

const load = (db, id) => { const g = db.prepare("SELECT * FROM room_groups WHERE id = ?").get(id); need(g, "Group not found", 404, "not_found"); return g; };
const pickedOn = (db, gid, typeId, d, ignore = 0) => db.prepare(`SELECT COUNT(*) c FROM reservations WHERE group_id = ? AND room_type_id = ? AND status IN ${ACTIVE} AND check_in <= ? AND check_out > ? AND id != ?`).get(gid, typeId, d, d, ignore).c;

/** Every night of the block must have enough free rooms for the block, counting what the group has already picked up (those rooms are booked, not free). */
function needFree(db, g, typeId, rooms) {
  const nights = roomTypeAvailability(db, typeId, g.arrival, g.departure, 0, { groupId: g.id }).nights;
  for (const n of nights) {
    const need_ = rooms - (g.id ? pickedOn(db, g.id, typeId, n.date) : 0);
    if (n.margin < need_) throw new AppError(`Not enough rooms on ${n.date}: ${Math.max(0, n.margin)} free, ${need_} needed for the block`, 409, "no_availability");
  }
}

export function createGroup(db, user, b) {
  return tx(db, () => {
    need(typeof b.name === "string" && b.name.trim(), "A group name is required");
    need(isDate(b.arrival) && isDate(b.departure) && b.departure > b.arrival, "Arrival and departure must be dates, departure after arrival");
    need(b.arrival >= businessDate(db), `Arrival cannot be before the business date (${businessDate(db)})`);
    if (b.cutoff_date) need(isDate(b.cutoff_date) && b.cutoff_date < b.arrival, "The cut-off date must be before arrival");
    const blocks = Array.isArray(b.blocks) ? b.blocks : [];
    need(blocks.length > 0, "Add at least one room block");
    const seen = new Set();
    for (const k of blocks) { need(!seen.has(k.room_type_id), "One block per room type"); seen.add(k.room_type_id); }
    const g0 = { id: 0, arrival: b.arrival, departure: b.departure };
    for (const k of blocks) {
      need(db.prepare("SELECT 1 FROM room_types WHERE id = ?").get(k.room_type_id), "Room type not found", 404, "not_found");
      int(k.rooms, "rooms", { min: 1, max: 1000 }); int(k.rate, "rate", { min: 0 });
      needFree(db, g0, k.room_type_id, k.rooms);
    }
    const contact = Number(db.prepare("INSERT INTO guests (name, phone, email) VALUES (?, ?, ?)").run(String(b.contact_name || b.name).trim(), String(b.contact_phone ?? ""), String(b.contact_email ?? "")).lastInsertRowid);
    const code = `G${String(nextCounter(db, "group_counter")).padStart(6, "0")}`;
    const folio = createFolio(db, { guest_id: contact, label: `Group master ${code}` });
    const id = Number(db.prepare(`INSERT INTO room_groups (code, name, contact_guest_id, account_id, arrival, departure, cutoff_date, master_room_billing, master_folio_id, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(code, b.name.trim(), contact, b.account_id ?? null, b.arrival, b.departure, b.cutoff_date || null, b.master_room_billing ? 1 : 0, folio, String(b.notes ?? ""), new Date().toISOString()).lastInsertRowid);
    for (const k of blocks) db.prepare("INSERT INTO room_group_blocks (group_id, room_type_id, rooms, rate) VALUES (?, ?, ?, ?)").run(id, k.room_type_id, k.rooms, k.rate);
    if (b.master_room_billing) db.prepare("INSERT INTO group_routes (group_id, dept, to_master) VALUES (?, 'room', 1)").run(id);
    audit(db, user?.id, "group.create", "group", id, { code, name: b.name, blocks: blocks.map((k) => `${k.room_type_id}x${k.rooms}@${k.rate}`), cutoff: b.cutoff_date ?? null });
    return { id, code, status: "tentative", master_folio_id: folio };
  });
}

export function updateGroup(db, user, id, patch) {
  return tx(db, () => {
    const g = load(db, id);
    need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    const sets = [], vals = [], changed = {};
    const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); changed[col] = v; };
    if (patch.status !== undefined) {
      need(["tentative", "quoted", "definite"].includes(patch.status), "Status must be tentative, quoted or definite (use cancel to cancel)");
      const now = stageOf(g);
      if (patch.status !== now) {
        need(!(patch.status === "definite" && now === "tentative"), "Send a quote first: a group goes tentative, then quoted, then definite", 409, "conflict");
        if (patch.status === "quoted") { need(db.prepare("SELECT 1 FROM room_group_blocks WHERE group_id = ?").get(id), "Add a room block before quoting", 409, "conflict"); set("status", "tentative"); set("quoted_at", new Date().toISOString()); }
        else if (patch.status === "definite") set("status", "definite");
        else { set("status", "tentative"); set("quoted_at", null); }
        changed.stage = patch.status;
      }
    }
    if (patch.contract_terms !== undefined) { need(typeof patch.contract_terms === "string" && patch.contract_terms.length <= 6000, "Contract terms: up to 6000 characters"); set("contract_terms", patch.contract_terms); }
    if (patch.cutoff_date !== undefined) { need(patch.cutoff_date === null || patch.cutoff_date === "" || (isDate(patch.cutoff_date) && patch.cutoff_date < g.arrival), "The cut-off date must be before arrival"); set("cutoff_date", patch.cutoff_date || null); }
    if (patch.name !== undefined) { need(String(patch.name).trim(), "A group name is required"); set("name", String(patch.name).trim()); }
    if (patch.notes !== undefined) set("notes", String(patch.notes));
    if (patch.master_room_billing !== undefined) { // the old single switch is now the rule for the room department
      set("master_room_billing", patch.master_room_billing ? 1 : 0);
      db.prepare("INSERT INTO group_routes (group_id, dept, to_master) VALUES (?, 'room', ?) ON CONFLICT(group_id, dept) DO UPDATE SET to_master = excluded.to_master").run(id, patch.master_room_billing ? 1 : 0);
    }
    if (sets.length) { db.prepare(`UPDATE room_groups SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id); audit(db, user?.id, "group.update", "group", id, changed); }
    return groupDetail(db, id);
  });
}

export function setBlock(db, user, id, { room_type_id, rooms, rate }) {
  return tx(db, () => {
    const g = load(db, id);
    need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    const cur = db.prepare("SELECT * FROM room_group_blocks WHERE group_id = ? AND room_type_id = ?").get(id, room_type_id);
    int(rooms, "rooms", { min: 0, max: 1000 }); int(rate, "rate", { min: 0 });
    const peak = Math.max(0, ...[...eachNight(g.arrival, g.departure)].map((d) => pickedOn(db, id, room_type_id, d)));
    need(rooms >= peak, `${peak} rooms are already picked up; the block cannot be smaller than that`);
    if (rooms > (cur?.rooms ?? 0)) needFree(db, g, room_type_id, rooms);
    if (rooms === 0) db.prepare("DELETE FROM room_group_blocks WHERE group_id = ? AND room_type_id = ?").run(id, room_type_id);
    else db.prepare("INSERT INTO room_group_blocks (group_id, room_type_id, rooms, rate) VALUES (?, ?, ?, ?) ON CONFLICT(group_id, room_type_id) DO UPDATE SET rooms = excluded.rooms, rate = excluded.rate").run(id, room_type_id, rooms, rate);
    audit(db, user?.id, "group.block", "group", id, { room_type_id, from: cur?.rooms ?? 0, to: rooms, rate });
    return groupDetail(db, id);
  });
}

/**
 * Create reservations from a rooming list (CSV with a header row). Columns: guest_name (required), room_type (name; optional when the group has one block),
 * check_in, check_out (default: the group's dates), adults, children, email, phone, notes, prefs. All rows are checked first; one bad row rejects the list.
 */
export function importRoomingList(db, user, id, csv, opts = {}) {
  return importRows(db, user, id, parseCsv(csv), opts);
}

/** The same list from an Excel .xlsx file (base64 in the request). Only a plain one-sheet workbook is accepted; see src/xlsx.js. */
export function importRoomingFile(db, user, id, { xlsx_base64, csv, ...opts }) {
  if (xlsx_base64 !== undefined) {
    need(typeof xlsx_base64 === "string" && /^[A-Za-z0-9+/=\s]+$/.test(xlsx_base64) && xlsx_base64.length <= 1_000_000, "The file could not be read. Choose an .xlsx file under 700 KB.");
    return importRows(db, user, id, readXlsx(Buffer.from(xlsx_base64, "base64")), opts);
  }
  return importRoomingList(db, user, id, csv, opts);
}

const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Rows: header row first. With `update`, a row whose guest name and dates match a guest already on the list changes that booking (adults, children, notes, preferences, email, phone)
 * instead of adding a second one; rows that match nobody are added. A row never changes a guest's room type or dates (cancel and add again for that). All rows are checked first.
 */
function importRows(db, user, id, rows, { dryRun = false, update = false } = {}) {
  return tx(db, () => {
    const g = load(db, id);
    need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    need(rows.length >= 2, "The list needs a header row and at least one guest");
    const head = rows[0].map((h) => String(h).trim().toLowerCase().replace(/\s+/g, "_"));
    const col = (n) => head.indexOf(n);
    need(col("guest_name") >= 0 || col("name") >= 0, "The header row needs a guest_name column");
    need(rows.length <= 501, "At most 500 guests per import");
    const blocks = db.prepare("SELECT b.*, t.name type FROM room_group_blocks b JOIN room_types t ON t.id = b.room_type_id WHERE b.group_id = ?").all(id);
    const byName = new Map(blocks.map((b) => [b.type.toLowerCase(), b]));
    const get = (r, ...names) => { for (const n of names) if (col(n) >= 0) return String(r[col(n)] ?? "").trim(); return ""; };
    const has = (...names) => names.some((n) => col(n) >= 0);
    const errors = [], plan = [], taken = new Set();
    rows.slice(1).forEach((r, i) => {
      const n = i + 2, fail = (m) => errors.push({ row: n, error: m });
      const name = get(r, "guest_name", "name");
      if (!name) return fail("guest_name is empty");
      const tn = get(r, "room_type"), block = tn ? byName.get(tn.toLowerCase()) : blocks.length === 1 ? blocks[0] : null;
      if (!block) return fail(tn ? `The group has no block for room type "${tn}"` : "room_type is needed when the group has several blocks");
      const ci = get(r, "check_in") || g.arrival, co = get(r, "check_out") || g.departure;
      if (!isDate(ci) || !isDate(co) || co <= ci) return fail("check_in and check_out must be dates (YYYY-MM-DD), check_out after check_in");
      if (ci < g.arrival || co > g.departure) return fail(`Dates must be inside the group's stay (${g.arrival} to ${g.departure})`);
      const adults = get(r, "adults") === "" ? 1 : Number(get(r, "adults")), children = get(r, "children") === "" ? 0 : Number(get(r, "children"));
      if (!Number.isInteger(adults) || adults < 1 || !Number.isInteger(children) || children < 0) return fail("adults must be 1 or more and children 0 or more");
      const p = { row: n, name, block, ci, co, adults, children, email: get(r, "email"), phone: get(r, "phone"), notes: get(r, "notes"), prefs: get(r, "prefs"), action: "create" };
      if (update) {
        const found = db.prepare(`SELECT r.*, gu.email, gu.phone FROM reservations r JOIN guests gu ON gu.id = r.guest_id WHERE r.group_id = ? AND r.status IN ${ACTIVE} AND r.check_in = ? AND r.check_out = ?`).all(id, ci, co).filter((m) => norm(db.prepare("SELECT name FROM guests WHERE id = ?").get(m.guest_id).name) === norm(name) && !taken.has(m.id));
        const dupSame = rows.slice(1).filter((x) => norm(get(x, "guest_name", "name")) === norm(name) && (get(x, "check_in") || g.arrival) === ci && (get(x, "check_out") || g.departure) === co).length;
        if (found.length > 1 || (found.length === 1 && dupSame > 1)) return fail(`"${name}" appears more than once with the same dates, so the match is ambiguous. Make the rows different (dates) or edit the booking by hand`);
        if (found.length === 1) {
          const m = found[0]; taken.add(m.id);
          if (tn && m.room_type_id !== block.room_type_id) return fail(`"${name}" is already booked as a different room type. A re-import does not change room types: cancel that booking and add the guest again`);
          Object.assign(p, { action: "update", member: m });
        }
      }
      plan.push(p);
    });
    if (errors.length) throw new AppError(`${errors.length} problem${errors.length === 1 ? "" : "s"} in the rooming list. Nothing was imported.`, 400, "rooming_list_invalid", { errors });
    const creates = plan.filter((p) => p.action === "create");
    // pickup per night must stay inside each block
    for (const b of blocks) {
      for (const d of eachNight(g.arrival, g.departure)) {
        const add = creates.filter((p) => p.block.room_type_id === b.room_type_id && p.ci <= d && d < p.co).length;
        if (add && pickedOn(db, id, b.room_type_id, d) + add > b.rooms) throw new AppError(`The ${b.type} block (${b.rooms}) is full on ${d}: ${pickedOn(db, id, b.room_type_id, d)} picked up, ${add} more in this list`, 409, "block_full");
      }
    }
    // what an update would change
    for (const p of plan.filter((x) => x.action === "update")) {
      const m = p.member, patch = {};
      if (has("adults") && p.adults !== m.adults) patch.adults = p.adults;
      if (has("children") && p.children !== m.children) patch.children = p.children;
      if (has("notes") && p.notes !== m.notes) patch.notes = p.notes;
      if (has("prefs") && p.prefs !== (m.prefs ?? "")) patch.prefs = p.prefs;
      const guest = {}; if (has("email") && p.email && p.email !== m.email) guest.email = p.email; if (has("phone") && p.phone && p.phone !== m.phone) guest.phone = p.phone;
      p.patch = patch; p.guest = guest; if (!Object.keys(patch).length && !Object.keys(guest).length) p.action = "unchanged";
    }
    const summary = () => ({ created: plan.filter((p) => p.action === "create").length, updated: plan.filter((p) => p.action === "update").length, unchanged: plan.filter((p) => p.action === "unchanged").length });
    if (dryRun) return { ok: true, dry_run: true, ...summary(), rows: plan.map((p) => ({ row: p.row, guest: p.name, action: p.action, room_type: p.block.type, check_in: p.ci, check_out: p.co, rate: p.block.rate })) };
    const created = [], changed = [];
    for (const p of plan) {
      if (p.action === "create") {
        const r = createReservation(db, user, { room_type_id: p.block.room_type_id, guest_name: p.name, check_in: p.ci, check_out: p.co, adults: p.adults, children: p.children, email: p.email, phone: p.phone,
          notes: p.notes, prefs: p.prefs, source: "group", rate_per_night: p.block.rate, group_id: id, account_id: g.account_id });
        created.push(r.code);
      } else if (p.action === "update") {
        if (Object.keys(p.patch).length) modifyReservation(db, user, p.member.id, p.patch);
        if (Object.keys(p.guest).length) updateGuest(db, user, p.member.guest_id, p.guest);
        changed.push(p.member.code);
      }
    }
    audit(db, user?.id, "group.rooming_list", "group", id, { guests: created.length, updated: changed.length, via: update ? "re-import" : "import" });
    return { ok: true, unchanged: summary().unchanged, created, updated: changed };
  });
}

export function cancelGroup(db, user, id, { reason = "" } = {}) {
  return tx(db, () => {
    const g = load(db, id);
    need(g.status !== "cancelled", "Already cancelled", 409, "conflict");
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required");
    const members = db.prepare("SELECT id FROM reservations WHERE group_id = ? AND status = 'reserved'").all(id);
    for (const m of members) cancelReservation(db, user, m.id, { fee: 0, reason: `group ${g.code} cancelled: ${reason.trim()}` });
    db.prepare("UPDATE room_groups SET status = 'cancelled' WHERE id = ?").run(id);
    audit(db, user?.id, "group.cancel", "group", id, { reason: reason.trim(), cancelled_members: members.length });
    return { id, status: "cancelled", cancelled_members: members.length };
  });
}

/** tentative -> quoted -> definite. "Quoted" is a tentative group that has had a quote issued; it holds rooms exactly like tentative. */
export const stageOf = (g) => (g.status === "tentative" && g.quoted_at ? "quoted" : g.status);

// ---------- deposit schedule ----------
/** Replace the deposit schedule (instalments with due dates). Payments are taken on the master bill; they settle the instalments in order. */
export function setDeposits(db, user, id, { schedule, remind_days, auto_release_unpaid, release_grace_days }) {
  return tx(db, () => {
    const g = load(db, id); need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    const list = Array.isArray(schedule) ? schedule : [];
    need(list.length <= 12, "At most 12 instalments");
    const clean = list.map((x, i) => {
      need(isDate(x.due_date), `Instalment ${i + 1}: the due date must be a date (YYYY-MM-DD)`);
      need(x.due_date <= g.departure, `Instalment ${i + 1}: due after the group has left`);
      return { label: String(x.label ?? "").slice(0, 60), due_date: x.due_date, amount: int(x.amount, `instalment ${i + 1} amount`, { min: 1 }) };
    }).sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0));
    db.prepare("DELETE FROM group_deposits WHERE group_id = ?").run(id);
    clean.forEach((x, i) => db.prepare("INSERT INTO group_deposits (group_id, seq, label, due_date, amount) VALUES (?, ?, ?, ?, ?)").run(id, i + 1, x.label, x.due_date, x.amount));
    const rd = remind_days === undefined ? g.deposit_remind_days : int(remind_days, "remind_days", { min: 0, max: 60 });
    const au = auto_release_unpaid === undefined ? g.auto_release_unpaid : auto_release_unpaid ? 1 : 0;
    const gr = release_grace_days === undefined ? g.release_grace_days : int(release_grace_days, "release_grace_days", { min: 0, max: 60 });
    db.prepare("UPDATE room_groups SET deposit_remind_days = ?, auto_release_unpaid = ?, release_grace_days = ? WHERE id = ?").run(rd, au, gr, id);
    audit(db, user?.id, "group.deposits", "group", id, { instalments: clean.length, total: clean.reduce((a, x) => a + x.amount, 0), remind_days: rd, auto_release_unpaid: au, grace_days: gr });
    return depositStatus(db, load(db, id));
  });
}

/** Instalments with what has been paid on the master bill (payments settle the earliest instalments first). */
export function depositStatus(db, g, today = businessDate(db)) {
  let paid = g.master_folio_id ? db.prepare("SELECT COALESCE(SUM(amount), 0) p FROM folio_lines WHERE folio_id = ? AND kind = 'payment'").get(g.master_folio_id).p : 0;
  const rows = db.prepare("SELECT * FROM group_deposits WHERE group_id = ? ORDER BY seq").all(g.id).map((d) => {
    const got = Math.max(0, Math.min(d.amount, paid)); paid -= got;
    const state = got >= d.amount ? "paid" : d.due_date < today ? "overdue" : "upcoming";
    return { seq: d.seq, label: d.label, due_date: d.due_date, amount: d.amount, paid: got, outstanding: d.amount - got, state, reminded_at: d.reminded_at, overdue_reminded_at: d.overdue_reminded_at };
  });
  return { instalments: rows, total: rows.reduce((a, x) => a + x.amount, 0), paid: rows.reduce((a, x) => a + x.paid, 0), overdue: rows.filter((x) => x.state === "overdue").reduce((a, x) => a + x.outstanding, 0),
    remind_days: g.deposit_remind_days, auto_release_unpaid: !!g.auto_release_unpaid, release_grace_days: g.release_grace_days };
}

/** Reminders (once each) before and after a due date, and the optional release of unpicked rooms when an instalment stays unpaid. Called every minute; cheap when nothing is due. */
export function depositTick(db, today = businessDate(db)) {
  let reminded = 0, released = 0;
  for (const g of db.prepare("SELECT * FROM room_groups WHERE status IN ('tentative','definite') AND id IN (SELECT group_id FROM group_deposits)").all()) {
    const money = fmt(db), contact = g.contact_guest_id ? db.prepare("SELECT name, email, phone FROM guests WHERE id = ?").get(g.contact_guest_id) : null;
    for (const d of depositStatus(db, g, today).instalments) {
      if (d.state === "paid") continue;
      const row = db.prepare("SELECT id FROM group_deposits WHERE group_id = ? AND seq = ?").get(g.id, d.seq);
      if (d.state === "upcoming" && !d.reminded_at && today >= addDays(d.due_date, -g.deposit_remind_days) && contact) {
        queueGroupMessage(db, { contact, subject: `Deposit reminder: ${g.name} (${g.code})`, body: `Dear ${contact.name},\n\nThe deposit instalment ${d.label || d.seq} of ${money(d.outstanding)} for ${g.name} (${g.code}) is due on ${d.due_date}.\nPlease arrange payment before then.` });
        db.prepare("UPDATE group_deposits SET reminded_at = ? WHERE id = ?").run(new Date().toISOString(), row.id); reminded++;
      }
      if (d.state === "overdue" && !d.overdue_reminded_at && contact) {
        queueGroupMessage(db, { contact, subject: `Deposit overdue: ${g.name} (${g.code})`, body: `Dear ${contact.name},\n\nThe deposit instalment ${d.label || d.seq} of ${money(d.outstanding)} for ${g.name} (${g.code}) was due on ${d.due_date} and has not been received.${g.auto_release_unpaid ? ` If it is not paid within ${g.release_grace_days} days the rooms not yet assigned to guests will be released.` : ""}` });
        db.prepare("UPDATE group_deposits SET overdue_reminded_at = ? WHERE id = ?").run(new Date().toISOString(), row.id); reminded++;
      }
      if (d.state === "overdue" && g.auto_release_unpaid && today > addDays(d.due_date, g.release_grace_days) && (!g.cutoff_date || g.cutoff_date >= today)) {
        // release the unpicked rooms now: the cut-off moves to yesterday. Guests already on the list keep their bookings.
        db.prepare("UPDATE room_groups SET cutoff_date = ? WHERE id = ?").run(addDays(today, -1), g.id);
        audit(db, null, "group.auto_release", "group", g.id, { code: g.code, instalment: d.seq, due: d.due_date, outstanding: d.outstanding, previous_cutoff: g.cutoff_date });
        released++; break;
      }
    }
  }
  return { reminded, released };
}

// ---------- attrition ----------
export function setAttrition(db, user, id, { attrition_bp, attrition_charge_bp }) {
  return tx(db, () => {
    const g = load(db, id); need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    need(!g.attrition_posted_at, "The attrition charge has already been posted; change it with a credit note", 409, "conflict");
    const bp = attrition_bp === null || attrition_bp === "" || attrition_bp === undefined ? null : int(attrition_bp, "attrition_bp", { min: 0, max: 10000 });
    const cbp = attrition_charge_bp === undefined ? g.attrition_charge_bp : int(attrition_charge_bp, "attrition_charge_bp", { min: 0, max: 10000 });
    db.prepare("UPDATE room_groups SET attrition_bp = ?, attrition_charge_bp = ? WHERE id = ?").run(bp, cbp, id);
    audit(db, user?.id, "group.attrition", "group", id, { allowed_shortfall_bp: bp, charge_bp: cbp });
    return attritionReport(db, load(db, id));
  });
}

/**
 * Attrition: the group contracted room nights (block x nights); it may fall short by `attrition_bp` without penalty. Beyond that the shortfall is charged at the block rate
 * x `attrition_charge_bp`. Assessed once the cut-off (or arrival, if there is no cut-off) has passed. Realised nights = nights of guests not cancelled.
 */
export function attritionReport(db, g, today = businessDate(db)) {
  if (g.attrition_bp === null || g.attrition_bp === undefined) return { clause: false };
  const nights = [...eachNight(g.arrival, g.departure)];
  const lines = db.prepare("SELECT b.room_type_id, b.rooms, b.rate, t.name type FROM room_group_blocks b JOIN room_types t ON t.id = b.room_type_id WHERE b.group_id = ? ORDER BY t.base_rate").all(g.id).map((b) => {
    const contracted = b.rooms * nights.length;
    const realised = db.prepare(`SELECT COALESCE(SUM(julianday(check_out) - julianday(check_in)), 0) n FROM reservations WHERE group_id = ? AND room_type_id = ? AND status IN ('reserved','checked_in','checked_out')`).get(g.id, b.room_type_id).n;
    const allowed = Math.floor((contracted * g.attrition_bp) / 10000), short = Math.max(0, contracted - Math.round(realised) - allowed);
    return { room_type: b.type, rate: b.rate, contracted, realised: Math.round(realised), allowed_shortfall: allowed, chargeable_shortfall: short, charge: Math.round((short * b.rate * g.attrition_charge_bp) / 10000) };
  });
  const assess_on = g.cutoff_date ?? g.arrival;
  return { clause: true, allowed_shortfall_bp: g.attrition_bp, charge_bp: g.attrition_charge_bp, assess_on, assessable: today > assess_on, lines, charge: lines.reduce((a, l) => a + l.charge, 0), posted_at: g.attrition_posted_at };
}

/** Post the attrition charge to the master bill, once. */
export function postAttrition(db, user, id) {
  return tx(db, () => {
    const g = load(db, id); need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    need(!g.attrition_posted_at, "The attrition charge has already been posted", 409, "conflict");
    const rep = attritionReport(db, g); need(rep.clause, "This group has no attrition clause", 409, "conflict");
    need(rep.assessable, `The shortfall can be charged after ${rep.assess_on}`, 409, "conflict");
    need(rep.charge > 0, "There is no shortfall beyond the allowed amount", 409, "conflict");
    need(g.master_folio_id && db.prepare("SELECT 1 FROM folios WHERE id = ? AND status = 'open'").get(g.master_folio_id), "The master bill is closed", 409, "conflict");
    const detail = rep.lines.filter((l) => l.charge > 0).map((l) => `${l.chargeable_shortfall} ${l.room_type} room nights`).join(", ");
    const line = postCharge(db, user, { folio_id: g.master_folio_id, dept: "cancellation", description: `Attrition charge ${g.code}: shortfall of ${detail}`, unit_amount: rep.charge, ref: `attrition:${g.id}` });
    db.prepare("UPDATE room_groups SET attrition_posted_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    audit(db, user?.id, "group.attrition_posted", "group", id, { charge: rep.charge, lines: rep.lines });
    return { line_id: line, charge: rep.charge };
  });
}

// ---------- master-bill routing ----------
export const ROUTE_DEPTS = ["room", "restaurant", "minibar", "laundry", "transport", "early_checkin", "late_checkout", "other"];
export function setRoutes(db, user, id, routes) {
  return tx(db, () => {
    const g = load(db, id); need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
    need(Array.isArray(routes) && routes.length <= 40, "routes must be a list");
    for (const r of routes) {
      need(typeof r.dept === "string" && /^[a-z_]{2,20}$/.test(r.dept), "A department is lower-case letters, for example room or restaurant");
      db.prepare("INSERT INTO group_routes (group_id, dept, to_master) VALUES (?, ?, ?) ON CONFLICT(group_id, dept) DO UPDATE SET to_master = excluded.to_master").run(id, r.dept, r.to_master ? 1 : 0);
    }
    const room = db.prepare("SELECT to_master FROM group_routes WHERE group_id = ? AND dept = 'room'").get(id);
    db.prepare("UPDATE room_groups SET master_room_billing = ? WHERE id = ?").run(room?.to_master ? 1 : 0, id);
    audit(db, user?.id, "group.routes", "group", id, { to_master: routes.filter((r) => r.to_master).map((r) => r.dept), to_guest: routes.filter((r) => !r.to_master).map((r) => r.dept) });
    return getRoutes(db, id);
  });
}
export function getRoutes(db, id) {
  const set = new Map(db.prepare("SELECT dept, to_master FROM group_routes WHERE group_id = ?").all(id).map((r) => [r.dept, !!r.to_master]));
  const depts = [...new Set([...ROUTE_DEPTS, ...db.prepare("SELECT DISTINCT dept FROM packages").all().map((p) => p.dept), ...set.keys()])];
  return depts.map((d) => ({ dept: d, to_master: set.get(d) ?? false }));
}

export function listGroups(db) {
  return db.prepare("SELECT * FROM room_groups ORDER BY arrival DESC, id DESC").all().map((g) => {
    const blocks = db.prepare("SELECT room_type_id, rooms FROM room_group_blocks WHERE group_id = ?").all(g.id);
    const peak = blocks.reduce((a, b) => a + Math.max(0, ...[...eachNight(g.arrival, g.departure)].map((d) => pickedOn(db, g.id, b.room_type_id, d))), 0);
    return { id: g.id, code: g.code, name: g.name, status: g.status, stage: stageOf(g), arrival: g.arrival, departure: g.departure, cutoff_date: g.cutoff_date, rooms_blocked: blocks.reduce((a, b) => a + b.rooms, 0), rooms_picked_up: peak };
  });
}

export function groupDetail(db, id) {
  const g = load(db, id), today = businessDate(db);
  const blocks = db.prepare("SELECT b.room_type_id, b.rooms, b.rate, t.name type FROM room_group_blocks b JOIN room_types t ON t.id = b.room_type_id WHERE b.group_id = ? ORDER BY t.base_rate").all(id).map((b) => {
    const per = [...eachNight(g.arrival, g.departure)].map((d) => ({ date: d, picked: pickedOn(db, id, b.room_type_id, d) }));
    return { ...b, picked_peak: Math.max(0, ...per.map((p) => p.picked)), nights: per };
  });
  const members = db.prepare(`SELECT r.id, r.code, r.status, r.check_in, r.check_out, r.rate_per_night, t.name room_type, gu.name guest, rm.number room FROM reservations r JOIN guests gu ON gu.id = r.guest_id
    JOIN room_types t ON t.id = r.room_type_id LEFT JOIN rooms rm ON rm.id = r.room_id WHERE r.group_id = ? ORDER BY r.id`).all(id);
  const holding = g.status !== "cancelled" && (!g.cutoff_date || today <= g.cutoff_date);
  return { deposits: depositStatus(db, g), attrition: attritionReport(db, g), routes: getRoutes(db, id), group: { ...g, stage: stageOf(g), master_room_billing: !!db.prepare("SELECT to_master FROM group_routes WHERE group_id = ? AND dept = 'room'").get(id)?.to_master, holding, days_to_cutoff: g.cutoff_date ? Math.round((Date.parse(g.cutoff_date) - Date.parse(today)) / 864e5) : null }, blocks, members, master_balance: g.master_folio_id ? folioBalance(db, g.master_folio_id) : 0 };
}

/** Once the cut-off has passed, note (once) how many unpicked rooms went back on sale. The inventory rule itself is computed, not scheduled. */
export function releaseTick(db) {
  const today = businessDate(db);
  let released = 0;
  for (const g of db.prepare("SELECT * FROM room_groups WHERE status IN ('tentative','definite') AND cutoff_date IS NOT NULL AND cutoff_date < ? AND released_at IS NULL").all(today)) {
    const blocks = db.prepare("SELECT room_type_id, rooms FROM room_group_blocks WHERE group_id = ?").all(g.id);
    const freed = blocks.reduce((a, b) => a + Math.max(0, b.rooms - Math.max(0, ...[...eachNight(g.arrival, g.departure)].map((d) => pickedOn(db, g.id, b.room_type_id, d)))), 0);
    db.prepare("UPDATE room_groups SET released_at = ? WHERE id = ?").run(new Date().toISOString(), g.id);
    audit(db, null, "group.released", "group", g.id, { code: g.code, rooms_released: freed, cutoff: g.cutoff_date });
    released++;
  }
  return { released };
}
void addDays;
