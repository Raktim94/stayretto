// A small test hotel: Standard rooms and Deluxe rooms, online booking on, business date 2030-03-04.
import { openDb, setSetting } from "../src/db.js";
const D = "2030-03-04";
export function hotel({ std = 3, dlx = 1 } = {}) {
  const db = openDb(":memory:");
  setSetting(db, "business_date", D); setSetting(db, "online_booking_enabled", "1");
  db.prepare("INSERT INTO users (id, username, name, role, pass_hash) VALUES (1, 'owner', 'Owner', 'owner', 'x')").run();
  const s = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Standard', 10000)").run().lastInsertRowid);
  for (let i = 1; i <= std; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(100 + i), s);
  const d = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Deluxe', 20000)").run().lastInsertRowid);
  for (let i = 1; i <= dlx; i++) db.prepare("INSERT INTO rooms (number, room_type_id) VALUES (?, ?)").run(String(200 + i), d);
  return { db, s, d };
}
