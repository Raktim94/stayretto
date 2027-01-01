// "Never oversell" under real concurrency: several processes write the same database file at the same moment. SQLite serialises writers
// (BEGIN IMMEDIATE + busy_timeout), so the availability check and the insert are one step. These tests prove it with separate processes,
// not with calls in one process (which could never interleave anyway).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, setSetting } from "../src/db.js";
import { roomTypeAvailability } from "../src/stays.js";
import { createGroup } from "../src/groups.js";

const WORKER = fileURLToPath(new URL("../test-support/race-worker.mjs", import.meta.url));
const run = (args) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [WORKER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => (code === 0 ? resolve(JSON.parse(out.trim().split("\n").pop())) : reject(new Error(`worker exit ${code}: ${err.slice(0, 400)}`))));
});

test("concurrent desk bookings and group pick-ups never oversell and never touch held rooms", { timeout: 60_000 }, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "race-")), "hotel.db");
  const db = openDb(path);
  setSetting(db, "business_date", "2030-03-04");
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Standard', 10000, 2, 1)").run().lastInsertRowid);
  for (let i = 1; i <= 5; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(100 + i), std);
  const g = createGroup(db, { id: 1, role: "owner" }, { name: "Race group", contact_name: "Org", arrival: "2030-03-10", departure: "2030-03-11", cutoff_date: "2030-03-08", blocks: [{ room_type_id: std, rooms: 2, rate: 7000 }] });
  db.close();
  const startAt = Date.now() + 1500;
  // 5 desk processes x 3 attempts fight for the 3 free rooms; 3 group processes x 2 attempts fight for the 2 held rooms
  const jobs = [
    ...Array.from({ length: 5 }, () => run([path, "desk", "3", String(startAt), String(std), String(g.id)])),
    // the group starts a moment later on purpose: if holds were ignored the desk would already have taken their rooms, and the test would show it
    ...Array.from({ length: 3 }, () => run([path, "group", "2", String(startAt + 80), String(std), String(g.id)])),
  ];
  const res = await Promise.all(jobs);
  const desk = res.filter((r) => r.role === "desk"), grp = res.filter((r) => r.role === "group");
  const deskOk = desk.reduce((a, r) => a + r.ok, 0), groupOk = grp.reduce((a, r) => a + r.ok, 0);
  assert.equal(deskOk, 3, `exactly the 3 unheld rooms are sold to the desk (got ${deskOk}; ${JSON.stringify(desk.map((r) => r.codes))})`);
  assert.equal(groupOk, 2, `exactly the 2 held rooms are picked up (got ${groupOk}; ${JSON.stringify(grp.map((r) => r.codes))})`);
  const check = openDb(path);
  assert.equal(check.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'reserved'").get().c, 5, "five bookings, five rooms");
  const nights = roomTypeAvailability(check, std, "2030-03-10", "2030-03-11", 0, { holds: false }).nights;
  assert.ok(nights.every((n) => n.margin >= 0 && n.booked <= n.total), "no night has more bookings than rooms");
  assert.equal(check.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c, 2);
  assert.ok(Object.keys(desk[0].codes).every((c) => c === "no_availability"), "the losers were refused cleanly, not crashed");
  check.close();
});

test("concurrent multi-room bookings and desk bookings never oversell, and a multi-room booking is never half taken", { timeout: 60_000 }, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "race-multi-")), "hotel.db");
  const db = openDb(path);
  setSetting(db, "business_date", "2030-03-04");
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Standard', 10000, 2, 1)").run().lastInsertRowid);
  for (let i = 1; i <= 5; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(100 + i), std);
  db.close();
  const startAt = Date.now() + 1500;
  // 4 processes x 2 attempts ask for two rooms at once; 4 processes x 2 attempts ask for one. Demand is 16 rooms for 5.
  const res = await Promise.all([
    ...Array.from({ length: 4 }, () => run([path, "multi", "2", String(startAt), String(std), "0"])),
    ...Array.from({ length: 4 }, () => run([path, "desk", "2", String(startAt), String(std), "0"])),
  ]);
  const multiOk = res.filter((r) => r.role === "multi").reduce((a, r) => a + r.ok, 0), deskOk = res.filter((r) => r.role === "desk").reduce((a, r) => a + r.ok, 0);
  const check = openDb(path);
  const booked = check.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'reserved'").get().c;
  assert.equal(booked, multiOk * 2 + deskOk, "every successful multi-room booking holds exactly two rooms, no half bookings");
  assert.ok(booked <= 5, `never more than 5 rooms sold (sold ${booked})`);
  assert.ok(booked >= 4, "the rooms were actually sold, not all refused");
  for (const row of check.prepare("SELECT booking_ref, COUNT(*) c FROM reservations WHERE booking_ref IS NOT NULL GROUP BY booking_ref").all()) assert.equal(row.c, 2, "no booking has lost one of its rooms");
  const nights = roomTypeAvailability(check, std, "2030-03-10", "2030-03-11", 0, { holds: false }).nights;
  assert.ok(nights.every((n) => n.margin >= 0));
  check.close();
});

test("channel bookings racing desk bookings, multi-room bookings and group pick-ups never oversell", { timeout: 90_000 }, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "race-channel-")), "hotel.db");
  const db = openDb(path);
  setSetting(db, "business_date", "2030-03-04"); setSetting(db, "channel_inbound_secret", "race-secret");
  const std = Number(db.prepare("INSERT INTO room_types (name, base_rate, max_adults, max_children) VALUES ('Standard', 10000, 2, 1)").run().lastInsertRowid);
  for (let i = 1; i <= 6; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(100 + i), std);
  const g = createGroup(db, { id: 1, role: "owner" }, { name: "Race group", contact_name: "Org", arrival: "2030-03-10", departure: "2030-03-11", cutoff_date: "2030-03-08", blocks: [{ room_type_id: std, rooms: 2, rate: 7000 }] });
  db.close();
  const startAt = Date.now() + 1500;
  // demand: channel 4x3, desk 3x2, multi 3x2 (two rooms each) and group 2x2 = 12 + 6 + 12 + 4 = 34 rooms for 6 (2 of them held for the group)
  const res = await Promise.all([
    ...Array.from({ length: 4 }, () => run([path, "channel", "3", String(startAt), String(std), String(g.id)])),
    ...Array.from({ length: 3 }, () => run([path, "desk", "2", String(startAt), String(std), String(g.id)])),
    ...Array.from({ length: 3 }, () => run([path, "multi", "2", String(startAt), String(std), String(g.id)])),
    ...Array.from({ length: 2 }, () => run([path, "group", "2", String(startAt + 50), String(std), String(g.id)])),
  ]);
  const ok = (role) => res.filter((r) => r.role === role).reduce((a, r) => a + r.ok, 0);
  const check = openDb(path);
  const live = check.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'reserved'").get().c;
  assert.equal(live, ok("channel") + ok("desk") + ok("multi") * 2 + ok("group"), "every success is exactly one booking row (two for a multi-room booking)");
  assert.equal(live, 6, `all six rooms sold, none twice (sold ${live}: channel ${ok("channel")}, desk ${ok("desk")}, multi ${ok("multi")}x2, group ${ok("group")})`);
  assert.equal(ok("group"), 2, "the two held rooms went to the group, not to the channel or the desk");
  assert.ok(check.prepare("SELECT COUNT(*) c FROM reservations WHERE group_id = ?").get(g.id).c === 2);
  for (const row of check.prepare("SELECT booking_ref, COUNT(*) c FROM reservations WHERE booking_ref IS NOT NULL GROUP BY booking_ref").all()) assert.equal(row.c, 2, "no half multi-room booking");
  const nights = roomTypeAvailability(check, std, "2030-03-10", "2030-03-11", 0, { holds: false }).nights;
  assert.ok(nights.every((n) => n.margin >= 0 && n.booked <= n.total));
  const lost = res.flatMap((r) => Object.keys(r.codes)); assert.ok(lost.every((c) => ["no_availability", "block_full"].includes(c)), `losers were refused cleanly: ${[...new Set(lost)]}`);
  check.close();
});
