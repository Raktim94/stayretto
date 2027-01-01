// CSV exports. Owners must be able to take their data away: every list a hotel needs for its accountant, authority or auditor.
import { audit } from "./db.js";
import { AppError, isDate, need } from "./db.js";
import { guestRegister } from "./guests.js";

const q = (v) => {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
export const toCsv = (columns, rows) => [columns.join(","), ...rows.map((r) => columns.map((c) => q(r[c])).join(","))].join("\r\n") + "\r\n";
const range = (from, to) => { need(isDate(from) && isDate(to) && to >= from, "from/to must be dates"); };
const money = (n) => (n / 100).toFixed(2);

/** One row per closed invoice with tax components as columns: suitable input for GST/VAT returns and accounting import. */
export function invoicesCsv(db, from, to) {
  range(from, to);
  const folios = db.prepare(
    `SELECT f.id, f.invoice_no, f.closed_at, COALESCE(g.name, '') guest, COALESCE(g.tax_id, '') guest_tax_id, COALESCE(g.state, '') place_of_supply, COALESCE(g.company, '') company
     FROM folios f LEFT JOIN guests g ON g.id = COALESCE(f.guest_id, (SELECT guest_id FROM reservations WHERE id = f.reservation_id))
     WHERE f.invoice_no IS NOT NULL AND substr(f.closed_at, 1, 10) BETWEEN ? AND ? ORDER BY f.invoice_no`).all(from, to);
  const names = new Set();
  const rows = folios.map((f) => {
    const lines = db.prepare("SELECT amount, tax, tax_detail FROM folio_lines WHERE folio_id = ? AND kind = 'charge'").all(f.id);
    const row = { invoice_no: f.invoice_no, date: f.closed_at.slice(0, 10), customer: f.guest, customer_tax_id: f.guest_tax_id, company: f.company, place_of_supply: f.place_of_supply, taxable_value: money(lines.reduce((a, l) => a + l.amount, 0)) };
    for (const l of lines) for (const c of l.tax_detail ? JSON.parse(l.tax_detail) : []) { const k = `tax_${c.name}`; names.add(k); row[k] = money((Number(row[k]?.replace?.(".", "")) || 0) + c.amount); }
    const taxTotal = lines.reduce((a, l) => a + l.tax, 0);
    row.total_tax = money(taxTotal); row.invoice_total = money(lines.reduce((a, l) => a + l.amount, 0) + taxTotal);
    return row;
  });
  const cols = ["invoice_no", "date", "customer", "customer_tax_id", "company", "place_of_supply", "taxable_value", ...[...names].sort(), "total_tax", "invoice_total"];
  return toCsv(cols, rows);
}

export function paymentsCsv(db, from, to) {
  range(from, to);
  return toCsv(["date", "folio", "invoice_no", "method", "amount", "reference", "posted_by"],
    db.prepare(`SELECT l.business_date date, l.folio_id folio, f.invoice_no, l.method, l.amount, l.ref reference, u.username posted_by FROM folio_lines l JOIN folios f ON f.id = l.folio_id LEFT JOIN users u ON u.id = l.posted_by
      WHERE l.kind = 'payment' AND l.business_date BETWEEN ? AND ? ORDER BY l.id`).all(from, to).map((r) => ({ ...r, amount: money(r.amount) })));
}

export function creditNotesCsv(db, from, to) {
  range(from, to);
  return toCsv(["number", "date", "against_invoice", "description", "amount", "tax", "reason"],
    db.prepare("SELECT number, business_date date, invoice_no against_invoice, description, amount, tax, reason FROM credit_notes WHERE business_date BETWEEN ? AND ? ORDER BY id").all(from, to).map((r) => ({ ...r, amount: money(r.amount), tax: money(r.tax) })));
}

export function guestRegisterCsv(db, from, to, foreignOnly = false, user = null) {
  range(from, to);
  const rows = guestRegister(db, { from, to, foreignOnly });
  audit(db, user?.id, "pii.export", "guest_register", `${from}..${to}`, { rows: rows.length, companions: rows.filter((r) => r.companion_of).length, foreign_only: foreignOnly });
  return toCsv(["code", "name", "nationality", "gender", "date_of_birth", "address", "phone", "email", "passport_no", "passport_issue_place", "passport_issue_date", "passport_expiry",
    "visa_no", "visa_type", "visa_expiry", "arrived_from", "next_destination", "purpose_of_visit", "check_in", "check_out", "room", "id_type", "id_number", "companion_of", "relation", "age", "nationality_assumed"], rows);
}

export function payrollBankCsv(db, runId) {
  const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(runId);
  need(run, "Payroll run not found", 404, "not_found");
  need(run.status === "finalized", "Bank files are produced only for finalized runs", 409, "not_final");
  return toCsv(["employee", "bank_account", "net_pay", "period"],
    db.prepare("SELECT e.name employee, e.bank_account, p.net FROM payslips p JOIN employees e ON e.id = p.employee_id WHERE p.run_id = ? ORDER BY e.name").all(runId)
      .map((r) => ({ employee: r.employee, bank_account: r.bank_account, net_pay: money(r.net), period: `${run.period_start}..${run.period_end}` })));
}

export function arAgingCsv(rows) {
  return toCsv(["account", "invoice_no", "issued_on", "due_on", "amount", "paid", "outstanding", "days_overdue", "bucket"],
    rows.map((r) => ({ ...r, amount: money(r.amount), paid: money(r.paid), outstanding: money(r.outstanding) })));
}

export function auditCsv(db, from, to) {
  range(from, to);
  return toCsv(["ts", "user", "action", "entity", "entity_id", "detail"],
    db.prepare("SELECT a.ts, u.username user, a.action, a.entity, a.entity_id, a.detail FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE substr(a.ts, 1, 10) BETWEEN ? AND ? ORDER BY a.id").all(from, to));
}

export { AppError };
