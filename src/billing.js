// Folios (guest bills), tax, payments, invoice numbering and the night audit.
// Folio lines are append-only (enforced by SQLite triggers): mistakes are fixed by a reversal, never an edit.
import { nightPackages } from "./packages.js";
import { closingBalances } from "./ledger.js";
import { routeFolio } from "./routing.js";
import { AppError, audit, businessDate, getSetting, int, need, nextCounter, setSetting, addDays, tx } from "./db.js";

/** Largest single charge or payment line in minor units (keeps every total inside exact integer range). */
export const MAX_LINE = 10_000_000_000;
const roundDiv = (n, d) => Math.round(n / d); // half away from zero is fine for non-negative amounts

export function createFolio(db, { reservation_id = null, guest_id = null, label = "Main" }) {
  return Number(db.prepare("INSERT INTO folios (reservation_id, guest_id, label) VALUES (?, ?, ?)").run(reservation_id, guest_id, label).lastInsertRowid);
}

/** Pick the tax rule for a department and per-unit price. Slab rules (min_unit/max_unit) model threshold-based rates. */
export function taxRateFor(db, dept, unitAmount) {
  const rule = db.prepare(
    `SELECT rate_bp FROM tax_rules WHERE deleted_at IS NULL AND dept = ? AND min_unit <= ? AND (max_unit IS NULL OR ? <= max_unit)
     ORDER BY min_unit DESC, id DESC LIMIT 1`).get(dept, unitAmount, unitAmount);
  return rule?.rate_bp ?? 0;
}

export function taxRuleFor(db, dept, unitAmount) {
  return db.prepare(
    `SELECT * FROM tax_rules WHERE deleted_at IS NULL AND dept = ? AND min_unit <= ? AND (max_unit IS NULL OR ? <= max_unit)
     ORDER BY min_unit DESC, id DESC LIMIT 1`).get(dept, unitAmount, unitAmount);
}

/** Split a tax amount into named components (e.g. CGST + SGST, or IGST) according to the rule and place of supply. */
export function splitTax(db, rule, taxTotal, interState) {
  if (!rule || !taxTotal) return [];
  const raw = (interState && rule.components_inter) || rule.components;
  const comps = raw ? JSON.parse(raw) : [{ name: rule.name, share_bp: 10000 }];
  let left = taxTotal;
  return comps.map((c, i) => {
    const amount = i === comps.length - 1 ? left : Math.round((taxTotal * c.share_bp) / 10000);
    left -= amount;
    return { name: c.name, rate_bp: Math.round((rule.rate_bp * c.share_bp) / 10000), amount };
  });
}

export function isInterState(db, folioId) {
  const home = getSetting(db, "home_state").trim().toLowerCase();
  if (!home) return false;
  const g = db.prepare(`SELECT g.state FROM folios f JOIN guests g ON g.id = COALESCE(f.guest_id, (SELECT guest_id FROM reservations WHERE id = f.reservation_id)) WHERE f.id = ?`).get(folioId);
  const st = (g?.state ?? "").trim().toLowerCase();
  return !!st && st !== home;
}

function openFolio(db, folioId) {
  const f = db.prepare("SELECT * FROM folios WHERE id = ?").get(folioId);
  need(f, "Folio not found", 404, "not_found");
  need(f.status === "open", "Folio is closed", 409, "folio_closed");
  return f;
}

export function postCharge(db, user, { folio_id, dept, description, qty = 1, unit_amount, ref = null, tax_rate_bp, route_as }) {
  return tx(db, () => {
    // a group guest's charge may belong on the group's master bill (per-department rules); `route_as` lets an included package follow the room rule
    const routed = routeFolio(db, folio_id, route_as ?? dept);
    if (routed && typeof description === "string") { folio_id = routed.folio_id; description = `${description} · ${routed.guest}`; }
    openFolio(db, folio_id);
    need(typeof dept === "string" && dept && typeof description === "string" && description, "dept and description are required");
    const q = int(qty, "qty", { min: 1, max: 100000 });
    const unit = int(unit_amount, "unit_amount", { max: MAX_LINE });
    const amount = q * unit;
    need(amount <= MAX_LINE, "Line total is too large; check the quantity and price", 400, "amount_too_large");
    const rule = tax_rate_bp == null ? taxRuleFor(db, dept, unit) : null;
    const rate = tax_rate_bp ?? rule?.rate_bp ?? 0;
    const tax = roundDiv(amount * rate, 10000);
    const detail = rule ? splitTax(db, rule, tax, isInterState(db, folio_id)) : [];
    const id = Number(db.prepare(
      `INSERT INTO folio_lines (folio_id, kind, business_date, dept, description, qty, amount, tax, tax_rate_bp, ref, posted_by, created_at, tax_detail)
       VALUES (?, 'charge', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(folio_id, businessDate(db), dept, description, q, amount, tax, rate, ref, user?.id ?? null, new Date().toISOString(), detail.length ? JSON.stringify(detail) : "").lastInsertRowid);
    audit(db, user?.id, "folio.charge", "folio", folio_id, { line: id, dept, amount, tax });
    return id;
  });
}

export function postPayment(db, user, { folio_id, method, amount, ref = null }) {
  return tx(db, () => {
    openFolio(db, folio_id);
    need(typeof method === "string" && method, "method is required (cash, card, upi, bank, ...)");
    const amt = int(amount, "amount", { min: method === "refund" ? -Number.MAX_SAFE_INTEGER : 1 });
    need(amt !== 0, "amount cannot be zero");
    need(Math.abs(amt) <= MAX_LINE, "Amount is too large", 400, "amount_too_large");
    need(method !== "refund" || amt < 0, "Refunds are negative amounts");
    if (method === "refund") {
      const paid = db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM folio_lines WHERE folio_id = ? AND kind = 'payment'").get(folio_id).s;
      need(-amt <= paid, `Refund exceeds what was paid on this folio (${paid} minor units available to refund)`, 409, "refund_exceeds_payment");
    }
    const id = Number(db.prepare(
      `INSERT INTO folio_lines (folio_id, kind, business_date, dept, description, qty, amount, method, ref, posted_by, created_at)
       VALUES (?, 'payment', ?, 'payment', ?, 1, ?, ?, ?, ?, ?)`).run(folio_id, businessDate(db), `Payment (${method})`, amt, method, ref, user?.id ?? null, new Date().toISOString()).lastInsertRowid);
    audit(db, user?.id, "folio.payment", "folio", folio_id, { line: id, method, amount: amt });
    return id;
  });
}

export function reverseLine(db, user, lineId, reason) {
  return tx(db, () => {
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required to reverse a line");
    const l = db.prepare("SELECT * FROM folio_lines WHERE id = ?").get(lineId);
    need(l, "Line not found", 404, "not_found");
    openFolio(db, l.folio_id);
    need(l.reverses_id === null, "A reversal cannot itself be reversed; post a new line instead", 409, "conflict");
    need(!db.prepare("SELECT 1 FROM folio_lines WHERE reverses_id = ?").get(lineId), "Line is already reversed", 409, "conflict");
    const id = Number(db.prepare(
      `INSERT INTO folio_lines (folio_id, kind, business_date, dept, description, qty, amount, tax, tax_rate_bp, method, reverses_id, posted_by, created_at, tax_detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(l.folio_id, l.kind, businessDate(db), l.dept, `REVERSAL: ${l.description} (${reason.trim()})`,
      l.qty, -l.amount, -l.tax, l.tax_rate_bp, l.method, lineId, user?.id ?? null, new Date().toISOString(),
      l.tax_detail ? JSON.stringify(JSON.parse(l.tax_detail).map((c) => ({ ...c, amount: -c.amount }))) : "").lastInsertRowid);
    audit(db, user?.id, "folio.reverse", "folio_line", lineId, { reason, reversal: id });
    return id;
  });
}

export function folioBalance(db, folioId) {
  const r = db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'charge' THEN amount + tax ELSE 0 END), 0) charges,
            COALESCE(SUM(CASE WHEN kind = 'payment' THEN amount ELSE 0 END), 0) payments
     FROM folio_lines WHERE folio_id = ?`).get(folioId);
  return r.charges - r.payments;
}

export function folioDetail(db, folioId) {
  const folio = db.prepare("SELECT * FROM folios WHERE id = ?").get(folioId);
  need(folio, "Folio not found", 404, "not_found");
  const lines = db.prepare("SELECT * FROM folio_lines WHERE folio_id = ? ORDER BY id").all(folioId);
  const sum = (k) => lines.filter((l) => l.kind === k).reduce((s, l) => s + l.amount + (k === "charge" ? l.tax : 0), 0);
  const tax = lines.reduce((s, l) => s + l.tax, 0);
  const guest = db.prepare(
    `SELECT g.name, g.phone, g.email, g.address FROM guests g WHERE g.id = COALESCE(?, (SELECT guest_id FROM reservations WHERE id = ?))`)
    .get(folio.guest_id, folio.reservation_id);
  const taxBreakdown = {};
  for (const l of lines.filter((x) => x.kind === "charge" && x.tax_rate_bp)) {
    const k = String(l.tax_rate_bp);
    taxBreakdown[k] ??= { rate_bp: l.tax_rate_bp, taxable: 0, tax: 0 };
    taxBreakdown[k].taxable += l.amount;
    taxBreakdown[k].tax += l.tax;
  }
  const components = {};
  for (const l of lines.filter((x) => x.kind === "charge" && x.tax_detail)) {
    for (const c of JSON.parse(l.tax_detail)) {
      const k = `${c.name}@${c.rate_bp}`;
      components[k] ??= { name: c.name, rate_bp: c.rate_bp, tax: 0 };
      components[k].tax += c.amount;
    }
  }
  return { ...folio, guest, lines, total_charges: sum("charge"), total_tax: tax, total_payments: sum("payment"),
    balance: sum("charge") - sum("payment"), tax_breakdown: Object.values(taxBreakdown), tax_components: Object.values(components) };
}

/** Closing a settled folio assigns the next gapless invoice number. */
export function closeFolioIfSettled(db, folioId) {
  return tx(db, () => {
    const f = db.prepare("SELECT * FROM folios WHERE id = ?").get(folioId);
    need(f, "Folio not found", 404, "not_found");
    if (f.status === "closed") return f.invoice_no;
    need(folioBalance(db, folioId) === 0, "Folio has an outstanding balance", 409, "balance_due");
    const hasLines = db.prepare("SELECT 1 FROM folio_lines WHERE folio_id = ?").get(folioId);
    let invoice = null;
    if (hasLines) invoice = getSetting(db, "invoice_prefix") + String(nextCounter(db, "invoice_counter")).padStart(6, "0");
    db.prepare("UPDATE folios SET status = 'closed', invoice_no = ?, closed_at = ? WHERE id = ?").run(invoice, new Date().toISOString(), folioId);
    return invoice;
  });
}

/**
 * Night audit: posts one room charge per in-house guest for the current business date (idempotent through a unique
 * ref), refuses to run while restaurant orders are still open, then rolls the business date forward one day.
 */
export function runNightAudit(db, user) {
  return tx(db, () => {
    const date = businessDate(db);
    const open = db.prepare("SELECT id FROM orders WHERE status = 'open' AND business_date <= ?").all(date);
    if (open.length) throw new AppError(`Bill or void open restaurant orders first: ${open.map((o) => "#" + o.id).join(", ")}`, 409, "open_orders");
    const stale = db.prepare("SELECT e.name FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE a.clock_out IS NULL AND a.business_date < ?").all(date);
    // an unclosed shift from an earlier date is a data problem; surface it, do not block the hotel's books
    const inHouse = db.prepare(
      `SELECT r.id, r.code, r.check_in, r.adults, r.children, r.rate_per_night, rm.number room, (SELECT name FROM guests WHERE id = r.guest_id) guest, (SELECT id FROM folios WHERE reservation_id = r.id ORDER BY id LIMIT 1) folio_id
       FROM reservations r JOIN rooms rm ON rm.id = r.room_id
       WHERE r.status = 'checked_in' AND r.check_in <= ? AND r.check_out > ?`).all(date, date);
    let posted = 0, revenue = 0;
    for (const r of inHouse) {
      // a night whose charge was reversed by a reopened audit is posted again under a new reference (room:ID:DATE#2, ...)
      let ref = `room:${r.id}:${date}`, already = false;
      for (let n = 2; ; n++) {
        const ex = db.prepare("SELECT id FROM folio_lines WHERE ref = ?").get(ref);
        if (!ex) break;
        if (!db.prepare("SELECT 1 FROM folio_lines WHERE reverses_id = ?").get(ex.id)) { already = true; break; }
        ref = `room:${r.id}:${date}#${n}`;
      }
      if (already) continue;
      const nightRate = db.prepare("SELECT rate FROM reservation_nights WHERE reservation_id = ? AND date = ?").get(r.id, date)?.rate ?? r.rate_per_night;
      const split = nightPackages(db, r, date, nightRate);
      postCharge(db, user, { folio_id: r.folio_id, dept: "room", description: `Room ${r.room} · ${date}`, unit_amount: split.room, ref }); // routed to the group master bill by the group's rules
      for (const l of split.lines) {
        // a package line is posted once per night (or per stay); a line reversed by a reopened audit is posted again under a new reference
        let pref = `pkg:${r.id}:${l.pkg.package_id}:${date}`, done = false;
        for (let n = 2; ; n++) {
          const ex = db.prepare("SELECT id FROM folio_lines WHERE ref = ?").get(pref);
          if (!ex) break;
          if (!db.prepare("SELECT 1 FROM folio_lines WHERE reverses_id = ?").get(ex.id)) { done = true; break; }
          pref = `pkg:${r.id}:${l.pkg.package_id}:${date}#${n}`;
        }
        if (done) continue;
        postCharge(db, user, { folio_id: r.folio_id, dept: l.pkg.dept, route_as: l.included ? "room" : undefined, description: `${l.pkg.name} · ${date}`, qty: l.qty, unit_amount: l.unit, ref: pref }); // an included package travels with the room rate
      }
      posted++;
      revenue += split.room;
    }
    const noShows = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'reserved' AND check_in <= ?").get(date).c;
    const overdue = db.prepare("SELECT code FROM reservations WHERE status = 'checked_in' AND check_out <= ?").all(date).map((r) => r.code);
    const close = closingBalances(db, date);
    db.prepare("INSERT INTO night_audits (business_date, closed_at, closed_by, rooms_posted, room_revenue, no_shows_pending, closing_folios, closing_city) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(date, new Date().toISOString(), user?.id ?? null, posted, revenue, noShows, close.folios, close.city);
    const next = addDays(date, 1);
    setSetting(db, "business_date", next);
    audit(db, user?.id, "night_audit", "business_date", date, { posted, revenue, noShows });
    return { closed: date, new_business_date: next, rooms_posted: posted, room_revenue: revenue,
      reservations_pending_arrival: noShows, overdue_departures: overdue, unclosed_shifts: stale.map((s) => s.name) };
  });
}
