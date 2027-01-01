// Packages and meal plans (#19): breakfast, parking, transfers. A package has a price, a department (so tax follows the right rule) and a basis:
// per night, per person per night (adults + children), or once per stay. On a rate plan it is copied onto each new booking; staff can add or remove
// packages on a booking. "Included" packages are carved out of the nightly room rate (the guest still pays the same rate, revenue lands in the right
// departments); "extra" packages are charged on top. Posting happens in the night audit. Prices are snapshotted on the booking.
import { AppError, audit, int, need, tx } from "./db.js";

const PER = ["night", "person_night", "stay"], MODES = ["included", "extra"];

export function createPackage(db, user, b) {
  need(typeof b.code === "string" && /^[A-Za-z0-9_-]{1,12}$/.test(b.code), "Code: up to 12 letters, digits, - or _");
  need(typeof b.name === "string" && b.name.trim(), "A name is required");
  need(typeof b.dept === "string" && /^[a-z_]{2,20}$/.test(b.dept), "Department: lower-case letters, for example restaurant, transport, other");
  need(PER.includes(b.per), `per must be one of ${PER.join(", ")}`);
  const price = int(b.price, "price", { min: 0 });
  try {
    const id = Number(db.prepare("INSERT INTO packages (code, name, dept, price, per, online) VALUES (?, ?, ?, ?, ?, ?)").run(b.code.toUpperCase(), b.name.trim(), b.dept, price, b.per, b.online ? 1 : 0).lastInsertRowid);
    audit(db, user?.id, "package.create", "package", id, { code: b.code, price, per: b.per, dept: b.dept });
    return { id, code: b.code.toUpperCase() };
  } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("That package code exists", 409, "conflict"); throw e; }
}
export function setPackageOnline(db, user, id, online) {
  const p = db.prepare("SELECT code FROM packages WHERE id = ?").get(id); need(p, "Package not found", 404, "not_found");
  db.prepare("UPDATE packages SET online = ? WHERE id = ?").run(online ? 1 : 0, id); audit(db, user?.id, "package.online", "package", id, { code: p.code, online: !!online });
  return { id, online: online ? 1 : 0 };
}
export const onlinePackages = (db) => db.prepare("SELECT id, name, price, per FROM packages WHERE active = 1 AND online = 1 ORDER BY code").all();
export const listPackages = (db) => db.prepare("SELECT * FROM packages ORDER BY active DESC, code").all();
export function deactivatePackage(db, user, id) {
  const p = db.prepare("SELECT * FROM packages WHERE id = ?").get(id); need(p, "Package not found", 404, "not_found");
  db.prepare("UPDATE packages SET active = 0 WHERE id = ?").run(id); audit(db, user?.id, "package.deactivate", "package", id, { code: p.code });
  return { id, active: 0 };
}

export function setPlanPackage(db, user, planId, packageId, mode) {
  need(db.prepare("SELECT 1 FROM rate_plans WHERE id = ?").get(planId), "Rate plan not found", 404, "not_found");
  need(db.prepare("SELECT 1 FROM packages WHERE id = ? AND active = 1").get(packageId), "Package not found", 404, "not_found");
  if (mode === null || mode === "") db.prepare("DELETE FROM rate_plan_packages WHERE rate_plan_id = ? AND package_id = ?").run(planId, packageId);
  else { need(MODES.includes(mode), "mode must be included or extra"); db.prepare("INSERT INTO rate_plan_packages (rate_plan_id, package_id, mode) VALUES (?, ?, ?) ON CONFLICT(rate_plan_id, package_id) DO UPDATE SET mode = excluded.mode").run(planId, packageId, mode); }
  audit(db, user?.id, "package.plan", "rate_plan", planId, { package_id: packageId, mode: mode || null });
  return planPackages(db, planId);
}
export const planPackages = (db, planId) => db.prepare("SELECT p.id, p.code, p.name, p.price, p.per, p.dept, rp.mode FROM rate_plan_packages rp JOIN packages p ON p.id = rp.package_id WHERE rp.rate_plan_id = ? ORDER BY p.code").all(planId);

export const reservationPackages = (db, resId) => db.prepare("SELECT package_id id, code, name, dept, price, per, mode FROM reservation_packages WHERE reservation_id = ? ORDER BY code").all(resId);

/** Copy a plan's packages onto a new booking (called by createReservation). */
export function copyPlanPackages(db, resId, planId) {
  if (!planId) return;
  db.prepare(`INSERT INTO reservation_packages (reservation_id, package_id, code, name, dept, price, per, mode)
    SELECT ?, p.id, p.code, p.name, p.dept, p.price, p.per, rp.mode FROM rate_plan_packages rp JOIN packages p ON p.id = rp.package_id WHERE rp.rate_plan_id = ? AND p.active = 1`).run(resId, planId);
}

/** Price of chosen extras (package ids) for a stay: per night, per person per night, or once. Decided here, never taken from the browser. */
export function priceExtras(db, ids, { nights, adults, children }) {
  return ids.map((id) => {
    const p = db.prepare("SELECT id, name, price, per FROM packages WHERE id = ?").get(id);
    const qty = (p.per === "stay" ? 1 : nights) * (p.per === "person_night" ? adults + children : 1);
    return { id: p.id, name: p.name, per: p.per, unit: p.price, qty, total: p.price * qty };
  });
}
/** What the "extra" packages on a booking add up to over the whole stay. "Included" packages are inside the room rate, so they are not counted. */
export function extrasTotal(db, r) {
  const nights = db.prepare("SELECT COUNT(*) c FROM reservation_nights WHERE reservation_id = ?").get(r.id).c || 1;
  return db.prepare("SELECT price, per FROM reservation_packages WHERE reservation_id = ? AND mode = 'extra'").all(r.id)
    .reduce((a, p) => a + p.price * (p.per === "stay" ? 1 : nights) * (p.per === "person_night" ? r.adults + r.children : 1), 0);
}

const units = (p, r) => (p.per === "person_night" ? r.adults + r.children : 1);

export function addReservationPackage(db, user, resId, packageId, mode = "extra") {
  return tx(db, () => {
    const r = db.prepare("SELECT * FROM reservations WHERE id = ?").get(resId); need(r, "Reservation not found", 404, "not_found");
    need(["reserved", "checked_in"].includes(r.status), "Packages can only be added to a booking that has not left", 409, "conflict");
    const p = db.prepare("SELECT * FROM packages WHERE id = ?").get(packageId); need(p, "Package not found", 404, "not_found");
    need(p.active, "That package is no longer offered");
    need(MODES.includes(mode), "mode must be included or extra");
    need(!db.prepare("SELECT 1 FROM reservation_packages WHERE reservation_id = ? AND package_id = ?").get(resId, packageId), "That package is already on this booking", 409, "conflict");
    if (mode === "included") {
      const lowest = db.prepare("SELECT MIN(rate) m FROM reservation_nights WHERE reservation_id = ?").get(resId).m ?? r.rate_per_night;
      const sum = reservationPackages(db, resId).filter((x) => x.mode === "included" && x.per !== "stay").reduce((a, x) => a + x.price * units(x, r), 0) + (p.per === "stay" ? 0 : p.price * units(p, r));
      need(sum <= lowest, "The included packages would cost more than the nightly room rate. Make it an extra, or raise the rate.");
    }
    db.prepare("INSERT INTO reservation_packages (reservation_id, package_id, code, name, dept, price, per, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(resId, p.id, p.code, p.name, p.dept, p.price, p.per, mode);
    audit(db, user?.id, "package.add", "reservation", resId, { code: p.code, mode });
    return reservationPackages(db, resId);
  });
}
export function removeReservationPackage(db, user, resId, packageId) {
  const info = db.prepare("DELETE FROM reservation_packages WHERE reservation_id = ? AND package_id = ?").run(resId, packageId);
  need(info.changes === 1, "That package is not on this booking", 404, "not_found");
  audit(db, user?.id, "package.remove", "reservation", resId, { package_id: packageId });
  return reservationPackages(db, resId);
}

/**
 * What the night audit posts for one in-house night: the room portion (rate minus included packages) and one line per package.
 * Returns { room, lines: [{ pkg, qty, unit, included }] }. A "stay" package is posted on the booking's first night only.
 */
export function nightPackages(db, r, date, rate) {
  let room = rate;
  const lines = [];
  for (const p of db.prepare("SELECT * FROM reservation_packages WHERE reservation_id = ? ORDER BY mode, code").all(r.id)) {
    if (p.per === "stay" && date !== r.check_in) continue;
    const qty = units(p, r);
    if (p.mode === "included") { const unit = Math.min(p.price, Math.floor(room / qty)); if (unit <= 0) continue; room -= unit * qty; lines.push({ pkg: p, qty, unit, included: true }); }
    else if (p.price > 0) lines.push({ pkg: p, qty, unit: p.price, included: false });
  }
  return { room, lines };
}
