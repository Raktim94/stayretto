// Management reports. Everything is derived from the append-only folio lines, so reports always reconcile with bills.
import { eachNight, isDate, need, nightsBetween } from "./db.js";

export function summary(db, from, to) {
  need(isDate(from) && isDate(to) && to >= from, "from/to must be dates");
  need(nightsBetween(from, to) <= 366, "Report range is limited to one year");
  const days = nightsBetween(from, to) + 1;
  const rooms = db.prepare("SELECT ooo_from, ooo_to FROM rooms WHERE active = 1").all();
  let available = 0;
  for (const d of eachNight(from, new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10)))
    for (const r of rooms) if (!(r.ooo_from && r.ooo_from <= d && (!r.ooo_to || d < r.ooo_to))) available++;

  const room = db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN amount >= 0 THEN 1 ELSE -1 END), 0) nights, COALESCE(SUM(amount), 0) revenue
     FROM folio_lines WHERE kind = 'charge' AND dept = 'room' AND business_date BETWEEN ? AND ?`).get(from, to);
  const byDept = db.prepare(
    `SELECT dept, SUM(amount) revenue, SUM(tax) tax FROM folio_lines WHERE kind = 'charge' AND business_date BETWEEN ? AND ?
     GROUP BY dept ORDER BY revenue DESC`).all(from, to);
  const payments = db.prepare(
    `SELECT method, SUM(amount) total FROM folio_lines WHERE kind = 'payment' AND business_date BETWEEN ? AND ? GROUP BY method ORDER BY total DESC`).all(from, to);
  const fb = db.prepare(
    `SELECT COUNT(*) orders, COALESCE(SUM(covers), 0) covers FROM orders WHERE status = 'paid' AND business_date BETWEEN ? AND ?`).get(from, to);
  const fbRevenue = db.prepare(
    `SELECT COALESCE(SUM(amount + tax), 0) v FROM folio_lines WHERE kind = 'charge' AND ref LIKE 'order:%' AND business_date BETWEEN ? AND ?`).get(from, to).v;
  const payroll = db.prepare(
    `SELECT COALESCE(SUM(p.gross), 0) gross FROM payslips p JOIN payroll_runs r ON r.id = p.run_id
     WHERE r.status = 'finalized' AND r.period_end BETWEEN ? AND ?`).get(from, to).gross;
  const revenue = byDept.reduce((s, d) => s + d.revenue, 0);
  const receivables = db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'charge' THEN amount + tax ELSE -amount END), 0) v FROM folio_lines l
     JOIN folios f ON f.id = l.folio_id WHERE f.status = 'open'`).get().v;
  const cn = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount), 0) amount, COALESCE(SUM(tax), 0) tax FROM credit_notes WHERE business_date BETWEEN ? AND ?").get(from, to);
  const expenses = db.prepare("SELECT COALESCE(SUM(amount), 0) v FROM expenses WHERE business_date BETWEEN ? AND ?").get(from, to).v;
  const netRevenue = revenue - cn.amount;
  const gop = netRevenue - expenses - payroll;
  return {
    from, to, days,
    credit_notes: cn, net_revenue: netRevenue, operating_expenses: expenses, gross_operating_profit: gop,
    trevpar: available ? Math.round(netRevenue / available) : 0, goppar: available ? Math.round(gop / available) : 0,
    occupancy_pct: available ? Math.round((room.nights / available) * 1000) / 10 : 0,
    room_nights_sold: room.nights, room_nights_available: available,
    adr: room.nights ? Math.round(room.revenue / room.nights) : 0,
    revpar: available ? Math.round(room.revenue / available) : 0,
    room_revenue: room.revenue, total_revenue: revenue, revenue_by_department: byDept, payments_by_method: payments,
    restaurant: { paid_orders: fb.orders, covers: fb.covers, revenue_incl_tax: fbRevenue, average_check: fb.orders ? Math.round(fbRevenue / fb.orders) : 0 },
    payroll_gross_finalized: payroll,
    labour_cost_pct_of_revenue: revenue ? Math.round((payroll / revenue) * 1000) / 10 : null,
    open_folio_balance: receivables,
  };
}

/** Revenue and nights by booking source (direct, walk-in, website, channel, ...). */
export function sourceReport(db, from, to) {
  need(isDate(from) && isDate(to) && to >= from, "from/to must be dates");
  return db.prepare(
    `SELECT r.source, COUNT(DISTINCT r.id) reservations, SUM(CASE WHEN l.amount >= 0 THEN 1 ELSE -1 END) room_nights, COALESCE(SUM(l.amount), 0) room_revenue
     FROM reservations r JOIN folios f ON f.reservation_id = r.id JOIN folio_lines l ON l.folio_id = f.id AND l.kind = 'charge' AND l.dept = 'room'
     WHERE l.business_date BETWEEN ? AND ? GROUP BY r.source ORDER BY room_revenue DESC`).all(from, to);
}

/** Pickup: how many bookings were created per day, and the nights they hold in a future window (pace). */
export function pickupReport(db, from, to) {
  need(isDate(from) && isDate(to) && to >= from, "from/to must be dates");
  return {
    created_per_day: db.prepare("SELECT substr(created_at, 1, 10) day, COUNT(*) bookings FROM reservations WHERE substr(created_at, 1, 10) BETWEEN ? AND ? GROUP BY day ORDER BY day").all(from, to),
    on_the_books: db.prepare(
      `SELECT n.date, COUNT(*) rooms_booked, SUM(n.rate) revenue FROM reservation_nights n JOIN reservations r ON r.id = n.reservation_id
       WHERE r.status IN ('reserved','checked_in') AND n.date BETWEEN ? AND ? GROUP BY n.date ORDER BY n.date`).all(from, to),
  };
}

/** Manager's flash: one day on one page. */
export function flash(db, date) {
  need(isDate(date), "date must be a date");
  const s = summary(db, date, date);
  const arrivals = db.prepare("SELECT COUNT(*) c FROM reservations WHERE check_in = ? AND status IN ('reserved','checked_in','checked_out')").get(date).c;
  const departures = db.prepare("SELECT COUNT(*) c FROM reservations WHERE check_out = ? AND status IN ('checked_in','checked_out')").get(date).c;
  const inHouse = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'checked_in'").get().c;
  const noShows = db.prepare("SELECT COUNT(*) c FROM reservations WHERE substr(no_show_at, 1, 10) = ?").get(date).c;
  return { date, occupancy_pct: s.occupancy_pct, adr: s.adr, revpar: s.revpar, room_revenue: s.room_revenue, total_revenue: s.total_revenue, restaurant: s.restaurant,
    arrivals, departures, in_house_now: inHouse, no_shows: noShows, payments_by_method: s.payments_by_method, credit_notes: s.credit_notes, open_folio_balance: s.open_folio_balance };
}
