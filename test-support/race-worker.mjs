// Worker for the concurrency test: a separate process on the same database file. Waits for a shared start time, then tries to book.
// Usage: node race-worker.mjs <db> <role: desk|group> <attempts> <startAtMs> <roomTypeId> <groupId>
import { createHmac } from "node:crypto";
import { getSetting, openDb } from "../src/db.js";
import { createReservation } from "../src/stays.js";
import { importRoomingList } from "../src/groups.js";
import { createBooking } from "../src/booking.js";
import { handleChannelReservation } from "../src/channels.js";

const [, , path, role, attempts, startAt, typeId, groupId] = process.argv;
const db = openDb(path);
while (Date.now() < Number(startAt)) { /* spin so every worker starts together */ }
let ok = 0; const codes = {};
for (let i = 0; i < Number(attempts); i++) {
  try {
    if (role === "desk") createReservation(db, { id: 1, role: "owner" }, { room_type_id: Number(typeId), guest_name: `Desk ${process.pid}-${i}`, check_in: "2030-03-10", check_out: "2030-03-11" });
    else if (role === "multi") createBooking(db, { id: 1, role: "owner" }, { rooms: [{ room_type_id: Number(typeId) }, { room_type_id: Number(typeId) }], guest_name: `Multi ${process.pid}-${i}`, check_in: "2030-03-10", check_out: "2030-03-11" });
    else if (role === "channel") {
      const raw = JSON.stringify({ action: "create", external_ref: `CH-${process.pid}-${i}`, room_type_id: Number(typeId), guest_name: `Channel ${process.pid}-${i}`, check_in: "2030-03-10", check_out: "2030-03-11", source: "channel" });
      handleChannelReservation(db, raw, createHmac("sha256", getSetting(db, "channel_inbound_secret")).update(raw).digest("hex"));
    }
    else importRoomingList(db, { id: 1, role: "owner" }, Number(groupId), `guest_name,room_type\nGroup ${process.pid}-${i},Standard\n`);
    ok++;
  } catch (e) { codes[e.code ?? e.message] = (codes[e.code ?? e.message] ?? 0) + 1; }
}
console.log(JSON.stringify({ role, ok, codes }));
db.close();
