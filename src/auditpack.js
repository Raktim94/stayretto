// Night audit pack (#23): control totals that must tie, exceptions a person should look at, and a printable page.
// "Controls" are checks the books can fail; "exceptions" are things that happened and deserve a second look.
import { businessDate, eachNight, addDays, getSetting, need, isDate } from "./db.js";
import { arAging } from "./finance.js";
import { closingBalances, rollForward } from "./ledger.js";
import { roomTypeAvailability } from "./stays.js";
import { esc, fmt, letterhead, page } from "./docs.js";

/** Everything the audit pack shows for one business date. */
export function auditPack(db, date = businessDate(db)) {
  need(isDate(date), "date must be YYYY-MM-DD");
  const closed = db.prepare("SELECT * FROM night_audits WHERE business_date = ?").get(date) ?? null;
  const revenueByDept = db.prepare(`SELECT dept, COALESCE(SUM(amount), 0) net, COALESCE(SUM(tax), 0) tax FROM folio_lines WHERE kind = 'charge' AND business_date = ? GROUP BY dept ORDER BY dept`).all(date);
  const paymentsByMethod = db.prepare(`SELECT COALESCE(method, 'other') method, COALESCE(SUM(amount), 0) total, COUNT(*) n FROM folio_lines WHERE kind = 'payment' AND business_date = ? GROUP BY method ORDER BY method`).all(date);
  const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);
  const charges = sum(revenueByDept, "net") + sum(revenueByDept, "tax"), payments = sum(paymentsByMethod, "total");

  // ledgers as they stand now: guest ledger (open bills of guests in house), advance deposits (open bills of guests not yet arrived), city ledger (invoiced to companies)
  const bal = (extra) => db.prepare(`SELECT COALESCE(SUM(CASE WHEN l.kind = 'charge' THEN l.amount + l.tax ELSE -l.amount END), 0) b FROM folio_lines l JOIN folios f ON f.id = l.folio_id JOIN reservations r ON r.id = f.reservation_id WHERE f.status = 'open' AND ${extra}`).get().b;
  const groupMasters = db.prepare("SELECT COALESCE(SUM(CASE WHEN l.kind = 'charge' THEN l.amount + l.tax ELSE -l.amount END), 0) b FROM folio_lines l JOIN folios f ON f.id = l.folio_id WHERE f.status = 'open' AND f.id IN (SELECT master_folio_id FROM room_groups WHERE master_folio_id IS NOT NULL)").get().b;
  const guestLedger = bal("r.status = 'checked_in'") + groupMasters, deposits = bal("r.status = 'reserved'"), cityLedger = arAging(db).total_outstanding;

  const controls = [];
  const check = (name, ok, detail) => controls.push({ name, ok, detail });
  // 1. every line sits in a folio, so folio balances add up to all lines (catches orphaned or misposted lines)
  const allLines = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'charge' THEN amount + tax ELSE -amount END), 0) b FROM folio_lines").get().b;
  const folioSum = db.prepare(`SELECT COALESCE(SUM(b), 0) b FROM (SELECT SUM(CASE WHEN l.kind = 'charge' THEN l.amount + l.tax ELSE -l.amount END) b FROM folio_lines l JOIN folios f ON f.id = l.folio_id GROUP BY f.id)`).get().b;
  check("Sum of folio balances equals the sum of all posted lines", allLines === folioSum, `${allLines} vs ${folioSum}`);
  // 2. the audit's own room revenue ties to the room charges dated that day (net of reversals)
  if (closed) {
    const room = db.prepare("SELECT COALESCE(SUM(amount), 0) a FROM folio_lines WHERE kind = 'charge' AND dept = 'room' AND business_date = ? AND (ref LIKE 'room:%' OR reverses_id IS NOT NULL)").get(date).a;
    check("Room revenue recorded by the audit equals room charges posted that day (after reversals)", closed.room_revenue === room, `${closed.room_revenue} vs ${room}`);
  }
  // 3. closed folios are settled
  const unsettled = db.prepare(`SELECT f.id FROM folios f WHERE f.status = 'closed' AND (SELECT COALESCE(SUM(CASE WHEN kind = 'charge' THEN amount + tax ELSE -amount END), 0) FROM folio_lines WHERE folio_id = f.id) != 0
    AND NOT EXISTS (SELECT 1 FROM ar_entries e WHERE e.folio_id = f.id)`).all();
  check("Every closed folio is settled (or moved to the city ledger)", unsettled.length === 0, unsettled.length ? `folios ${unsettled.map((f) => f.id).join(", ")}` : "none open");
  // 4. never more booked than usable rooms, any night in the next year
  const over = [];
  for (const t of db.prepare("SELECT id, name FROM room_types").all()) {
    const worst = roomTypeAvailability(db, t.id, date, addDays(date, 366), 0, { holds: false }).nights.find((n) => n.margin < 0);
    if (worst) over.push(`${t.name} on ${worst.date}`);
  }
  check("No room type is overbooked on any night in the next year", over.length === 0, over.join("; ") || "ok");
  // 5. each in-house guest has exactly one room charge for the date once the audit is closed
  if (closed) {
    const inHouse = db.prepare("SELECT r.id, r.code FROM reservations r WHERE r.status IN ('checked_in','checked_out') AND r.room_id IS NOT NULL AND r.check_in <= ? AND r.check_out > ?").all(date, date);
    const missing = inHouse.filter((r) => !db.prepare("SELECT 1 FROM folio_lines l WHERE l.ref LIKE ? AND l.business_date = ? AND l.dept = 'room' AND l.kind = 'charge' AND l.reverses_id IS NULL").get(`room:${r.id}:${date}%`, date)); // on the guest's bill or on a group master bill
    check("Every guest who stayed that night was charged for it", missing.length === 0, missing.length ? missing.map((r) => r.code).join(", ") : `${inHouse.length} rooms`);
  }

  // 6. the day's ledger roll-forward ties, and what the audit stored when it closed still matches the lines
  const roll = rollForward(db, date);
  check("Ledger roll-forward ties (opening + movements = closing, folios and city ledger)", roll.ok, roll.ok ? "ok" : `folios ${roll.folio_ok ? "ok" : "differ"}, city ledger ${roll.city_ok ? "ok" : "differ"}, transfers ${roll.transfers_tie ? "tie" : "differ"}`);
  if (closed && closed.closing_folios != null) {
    const now = closingBalances(db, date);
    check("Closing balances stored by the night audit still match the posted lines", now.folios === closed.closing_folios && now.city === closed.closing_city,
      now.folios === closed.closing_folios && now.city === closed.closing_city ? "unchanged since the audit closed" : `stored ${closed.closing_folios}/${closed.closing_city}, now ${now.folios}/${now.city}: something was posted into a closed day`);
  }

  const lines = (where, p = []) => db.prepare(`SELECT l.id, l.dept, l.description, l.amount, l.tax, l.kind, u.username FROM folio_lines l LEFT JOIN users u ON u.id = l.posted_by WHERE l.business_date = ? AND ${where} ORDER BY l.id`).all(date, ...p);
  const exceptions = {
    reversals: lines("l.reverses_id IS NOT NULL"),
    discounts: lines("l.description LIKE 'Discount%' OR l.dept = 'discount'"),
    large_payments: lines("l.kind = 'payment' AND l.amount >= 100000"),
    no_shows_pending: db.prepare("SELECT r.code, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.status = 'reserved' AND r.check_in <= ? AND r.hold_expires_at IS NULL").all(date),
    overdue_departures: db.prepare("SELECT r.code, g.name FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.status = 'checked_in' AND r.check_out <= ?").all(date),
    rooms_out_of_order: db.prepare("SELECT number, ooo_reason reason FROM rooms WHERE active = 1 AND ooo_from IS NOT NULL AND ooo_from <= ? AND (ooo_to IS NULL OR ooo_to > ?)").all(date, date),
    audit_log_events: db.prepare("SELECT action, COUNT(*) n FROM audit_log WHERE substr(ts, 1, 10) = ? AND action IN ('night_audit.reopen','pii.view','pii.export','approval.approve','approval.reject','folio.reverse','settings.update') GROUP BY action").all(date),
  };
  return { business_date: date, closed, revenue_by_dept: revenueByDept, payments_by_method: paymentsByMethod,
    roll_forward: roll, totals: { charges, payments, net_movement: charges - payments }, ledgers: { guest_ledger: guestLedger, advance_deposits: deposits, city_ledger: cityLedger, as_of_now: true },
    controls, all_controls_pass: controls.every((c) => c.ok), exceptions };
}

export function auditPackHtml(db, date) {
  const p = auditPack(db, date), m = fmt(db);
  const t = (head, rows) => `<table class="lines"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.join("") || `<tr><td colspan="${head.length}"><i>None</i></td></tr>`}</tbody></table>`;
  const ex = p.exceptions;
  return page(`Night audit pack ${p.business_date}`, `${letterhead(db)}<h2>Night audit pack: business date ${esc(p.business_date)}</h2>
    <p>${p.closed ? `Audit closed ${esc(p.closed.closed_at.slice(0, 16).replace("T", " "))}: ${p.closed.rooms_posted} room charges posted, ${m(p.closed.room_revenue)} room revenue.` : "<b>This business date has not been closed yet.</b> Figures are live."}</p>
    <h3>Control totals</h3>${t(["Check", "Result", "Detail"], p.controls.map((c) => `<tr><td>${esc(c.name)}</td><td><b>${c.ok ? "PASS" : "FAIL"}</b></td><td>${esc(c.detail)}</td></tr>`))}
    <h3>Revenue by department</h3>${t(["Department", "Net", "Tax"], p.revenue_by_dept.map((r) => `<tr><td>${esc(r.dept)}</td><td class="num">${m(r.net)}</td><td class="num">${m(r.tax)}</td></tr>`))}
    <h3>Payments by method</h3>${t(["Method", "Count", "Total"], p.payments_by_method.map((r) => `<tr><td>${esc(r.method)}</td><td class="num">${r.n}</td><td class="num">${m(r.total)}</td></tr>`))}
    <p>Charges incl. tax ${m(p.totals.charges)} · payments ${m(p.totals.payments)} · net movement ${m(p.totals.net_movement)}</p>
    <h3>Ledgers (as of the time this was printed)</h3>${t(["Ledger", "Balance"], [["Guest ledger (guests in house)", p.ledgers.guest_ledger], ["Advance deposits (guests not yet arrived)", p.ledgers.advance_deposits], ["City ledger (invoiced to companies)", p.ledgers.city_ledger]].map(([n, v]) => `<tr><td>${n}</td><td class="num">${m(v)}</td></tr>`))}
    <h3>Ledger roll-forward</h3>${t(["", "Opening", "Charges / in", "Payments / out", "To city ledger", "Closing"], [
      `<tr><td>Folio balances</td><td class="num">${m(p.roll_forward.folios.opening)}</td><td class="num">${m(p.roll_forward.folios.charges)}</td><td class="num">${m(p.roll_forward.folios.payments)}</td><td class="num">${m(p.roll_forward.folios.to_city)}</td><td class="num">${m(p.roll_forward.folios.closing)}</td></tr>`,
      `<tr><td>City ledger</td><td class="num">${m(p.roll_forward.city.opening)}</td><td class="num">${m(p.roll_forward.city.in)}</td><td class="num">${m(p.roll_forward.city.received)}</td><td class="num">&nbsp;</td><td class="num">${m(p.roll_forward.city.closing)}</td></tr>`])}
    <h3>Exceptions to review</h3>
    <p><b>Reversals (${ex.reversals.length})</b></p>${t(["Line", "Description", "Amount", "By"], ex.reversals.map((l) => `<tr><td>${l.id}</td><td>${esc(l.description)}</td><td class="num">${m(l.amount + l.tax)}</td><td>${esc(l.username ?? "system")}</td></tr>`))}
    <p><b>Discounts (${ex.discounts.length})</b></p>${t(["Line", "Description", "Amount", "By"], ex.discounts.map((l) => `<tr><td>${l.id}</td><td>${esc(l.description)}</td><td class="num">${m(l.amount + l.tax)}</td><td>${esc(l.username ?? "system")}</td></tr>`))}
    <p><b>Bookings due but not arrived (${ex.no_shows_pending.length})</b>: ${esc(ex.no_shows_pending.map((r) => `${r.code} ${r.name}`).join(", ") || "none")}</p>
    <p><b>Guests past their departure date (${ex.overdue_departures.length})</b>: ${esc(ex.overdue_departures.map((r) => `${r.code} ${r.name}`).join(", ") || "none")}</p>
    <p><b>Rooms out of order (${ex.rooms_out_of_order.length})</b>: ${esc(ex.rooms_out_of_order.map((r) => `${r.number}${r.reason ? " (" + r.reason + ")" : ""}`).join(", ") || "none")}</p>
    <p><b>Sensitive actions logged today</b>: ${esc(ex.audit_log_events.map((e) => `${e.action} x${e.n}`).join(", ") || "none")}</p>
    <p class="small">Prepared by: ______________ &nbsp; Reviewed by: ______________</p>`);
}
