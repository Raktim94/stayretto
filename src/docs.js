// Printable documents as plain HTML (invoice, credit note, receipt, kitchen ticket, registration card, payslip, statement).
// Open in the browser and use Print > Save as PDF. No PDF library is needed, so there is nothing extra to install or patch.
import { SENSITIVE, decryptGuest, getSignature } from "./pii.js";
import { audit, getSetting, need } from "./db.js";
import { folioDetail } from "./billing.js";
import { listCompanions } from "./guestdata.js";
import { orderDetail } from "./restaurant.js";

export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function currencyDigits(code) {
  try { return new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits; } catch { return 2; }
}
export function fmt(db) {
  const code = getSetting(db, "currency"), digits = currencyDigits(code);
  let f;
  try { f = new Intl.NumberFormat("en", { style: "currency", currency: code }); } catch { f = { format: (n) => `${code} ${n.toFixed(digits)}` }; }
  return (minor) => f.format(minor / 10 ** digits);
}
export const page = (title, body, cls = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="/print.css"></head><body class="${cls}"><div class="no-print bar"><button id="print-btn" type="button">Print or save as PDF</button></div><main>${body}</main><script src="/print.js"></script></body></html>`;

export function letterhead(db) {
  const tid = getSetting(db, "hotel_tax_id");
  return `<header class="lh"><h1>${esc(getSetting(db, "hotel_name"))}</h1><p>${esc(getSetting(db, "hotel_address")).replace(/\n/g, "<br>")}</p>
    <p>${[getSetting(db, "hotel_phone"), getSetting(db, "hotel_email")].filter(Boolean).map(esc).join(" · ")}</p>${tid ? `<p><b>${esc(getSetting(db, "tax_id_label"))}:</b> ${esc(tid)}</p>` : ""}</header>`;
}
const codeFor = (db, dept) => db.prepare("SELECT code FROM tax_rules WHERE deleted_at IS NULL AND dept = ? AND code != '' LIMIT 1").get(dept)?.code ?? "";
const pct = (bp) => `${(bp / 100).toFixed(bp % 100 ? 2 : 0)}%`;

export function invoiceHtml(db, folioId) {
  const f = folioDetail(db, folioId), m = fmt(db), taxId = getSetting(db, "hotel_tax_id");
  const res = f.reservation_id ? db.prepare("SELECT r.code, r.check_in, r.check_out, rm.number room FROM reservations r LEFT JOIN rooms rm ON rm.id = r.room_id WHERE r.id = ?").get(f.reservation_id) : null;
  const g = f.guest ? db.prepare("SELECT * FROM guests WHERE id = COALESCE(?, (SELECT guest_id FROM reservations WHERE id = ?))").get(f.guest_id, f.reservation_id) : null;
  const charges = f.lines.filter((l) => l.kind === "charge"), pays = f.lines.filter((l) => l.kind === "payment");
  const credit = db.prepare("SELECT * FROM credit_notes WHERE folio_id = ? ORDER BY id").all(folioId);
  const title = f.invoice_no ? (taxId ? "Tax invoice" : "Invoice") : "Statement of account (not an invoice: folio still open)";
  return page(`${title} ${f.invoice_no ?? ""}`, `${letterhead(db)}
    <h2>${esc(title)}</h2>
    <table class="meta"><tr><td><b>Invoice no.</b> ${esc(f.invoice_no ?? "—")}<br><b>Date</b> ${esc((f.closed_at ?? new Date().toISOString()).slice(0, 10))}${res ? `<br><b>Reservation</b> ${esc(res.code)}<br><b>Stay</b> ${esc(res.check_in)} to ${esc(res.check_out)}${res.room ? `<br><b>Room</b> ${esc(res.room)}` : ""}` : ""}</td>
    <td><b>Billed to</b><br>${esc(g?.name ?? "Walk-in guest")}${g?.company ? `<br>${esc(g.company)}` : ""}${g?.address ? `<br>${esc(g.address).replace(/\n/g, "<br>")}` : ""}${g?.tax_id ? `<br><b>${esc(getSetting(db, "tax_id_label"))}:</b> ${esc(g.tax_id)}` : ""}${g?.state ? `<br><b>Place of supply:</b> ${esc(g.state)}` : getSetting(db, "home_state") ? `<br><b>Place of supply:</b> ${esc(getSetting(db, "home_state"))}` : ""}</td></tr></table>
    <table class="lines"><thead><tr><th>Date</th><th>Description</th><th>Code</th><th class="n">Qty</th><th class="n">Taxable</th><th class="n">Tax</th><th class="n">Total</th></tr></thead><tbody>
    ${charges.map((l) => `<tr><td>${esc(l.business_date)}</td><td>${esc(l.description)}</td><td>${esc(codeFor(db, l.dept))}</td><td class="n">${l.qty}</td><td class="n">${m(l.amount)}</td><td class="n">${l.tax ? m(l.tax) : ""}</td><td class="n">${m(l.amount + l.tax)}</td></tr>`).join("")}
    </tbody></table>
    <table class="totals"><tr><td>Taxable value</td><td class="n">${m(charges.reduce((a, l) => a + l.amount, 0))}</td></tr>
    ${f.tax_components.map((c) => `<tr><td>${esc(c.name)} @ ${pct(c.rate_bp)}</td><td class="n">${m(c.tax)}</td></tr>`).join("") || (f.total_tax ? `<tr><td>Tax</td><td class="n">${m(f.total_tax)}</td></tr>` : "")}
    <tr class="grand"><td>Invoice total</td><td class="n">${m(f.total_charges)}</td></tr>
    ${pays.map((p) => `<tr><td>Paid: ${esc(p.method)} (${esc(p.business_date)})</td><td class="n">−${m(p.amount)}</td></tr>`).join("")}
    <tr class="grand"><td>Balance due</td><td class="n">${m(f.balance)}</td></tr></table>
    ${credit.length ? `<p class="small">Credit notes issued against this invoice: ${credit.map((c) => esc(c.number)).join(", ")}</p>` : ""}
    <p class="small">${esc(getSetting(db, "invoice_footer"))}</p>`);
}

export function creditNoteHtml(db, id) {
  const c = db.prepare("SELECT * FROM credit_notes WHERE id = ?").get(id);
  need(c, "Credit note not found", 404, "not_found");
  const m = fmt(db), f = folioDetail(db, c.folio_id);
  const det = c.tax_detail ? JSON.parse(c.tax_detail) : [];
  return page(`Credit note ${c.number}`, `${letterhead(db)}<h2>Credit note</h2>
    <table class="meta"><tr><td><b>Credit note no.</b> ${esc(c.number)}<br><b>Date</b> ${esc(c.business_date)}<br><b>Against invoice</b> ${esc(c.invoice_no)}</td><td><b>Customer</b><br>${esc(f.guest?.name ?? "")}</td></tr></table>
    <table class="lines"><thead><tr><th>Description</th><th class="n">Amount</th></tr></thead><tbody><tr><td>${esc(c.description)}<br><span class="small">Reason: ${esc(c.reason)}</span></td><td class="n">${m(c.amount)}</td></tr></tbody></table>
    <table class="totals">${det.map((x) => `<tr><td>${esc(x.name)} @ ${pct(x.rate_bp)}</td><td class="n">${m(x.amount)}</td></tr>`).join("") || (c.tax ? `<tr><td>Tax</td><td class="n">${m(c.tax)}</td></tr>` : "")}<tr class="grand"><td>Total credited</td><td class="n">${m(c.amount + c.tax)}</td></tr></table>`);
}

/** 80 mm receipt for a restaurant order (or any closed folio). */
export function receiptHtml(db, folioId) {
  const f = folioDetail(db, folioId), m = fmt(db);
  return page(`Receipt ${f.invoice_no ?? ""}`, `<header class="lh c"><h1>${esc(getSetting(db, "hotel_name"))}</h1><p>${esc(getSetting(db, "hotel_address")).replace(/\n/g, "<br>")}</p>${getSetting(db, "hotel_tax_id") ? `<p>${esc(getSetting(db, "tax_id_label"))}: ${esc(getSetting(db, "hotel_tax_id"))}</p>` : ""}</header>
    <p class="c">${esc(f.invoice_no ?? "")}<br>${esc((f.closed_at ?? "").slice(0, 16).replace("T", " "))}</p><hr>
    <table class="rc">${f.lines.filter((l) => l.kind === "charge").map((l) => `<tr><td>${l.qty}× ${esc(l.description.replace(/ \(order #.*$/, ""))}</td><td class="n">${m(l.amount)}</td></tr>`).join("")}</table><hr>
    <table class="rc">${f.tax_components.map((c) => `<tr><td>${esc(c.name)} ${pct(c.rate_bp)}</td><td class="n">${m(c.tax)}</td></tr>`).join("") || (f.total_tax ? `<tr><td>Tax</td><td class="n">${m(f.total_tax)}</td></tr>` : "")}
    <tr class="grand"><td>TOTAL</td><td class="n">${m(f.total_charges)}</td></tr>${f.lines.filter((l) => l.kind === "payment").map((p) => `<tr><td>${esc(p.method)}</td><td class="n">${m(p.amount)}</td></tr>`).join("")}</table>
    <p class="c small">${esc(getSetting(db, "invoice_footer")) || "Thank you"}</p>`, "receipt");
}

export function kotHtml(db, orderId, station) {
  const o = orderDetail(db, orderId);
  const items = o.items.filter((i) => i.status === "sent" && (!station || i.station === station));
  return page(`KOT order ${orderId}`, `<h1 class="c">${esc(station ? station.toUpperCase() : "KITCHEN")} ORDER</h1><p class="c">${esc(o.table_name ?? "Takeaway")} · order #${orderId} · ${new Date().toISOString().slice(11, 16)}</p><hr>
    <table class="rc">${items.map((i) => `<tr><td class="big">${i.qty}× ${esc(i.name)}${i.note ? `<br><span class="small">** ${esc(i.note)}</span>` : ""}</td></tr>`).join("")}</table>`, "receipt");
}

export function registrationCardHtml(db, reservationId, user = null) {
  const r = db.prepare("SELECT r.*, t.name room_type, rm.number room FROM reservations r JOIN room_types t ON t.id = r.room_type_id LEFT JOIN rooms rm ON rm.id = r.room_id WHERE r.id = ?").get(reservationId);
  need(r, "Reservation not found", 404, "not_found");
  const g = { ...decryptGuest(db, db.prepare("SELECT * FROM guests WHERE id = ?").get(r.guest_id)), signature: getSignature(db, r.guest_id) };
  const comp = listCompanions(db, reservationId, { full: true });
  audit(db, user?.id, "pii.view", "guest", r.guest_id, { fields: SENSITIVE.filter((f) => g[f]), purpose: "registration card printed", ...(comp.length && { companions: comp.length }) });
  const row = (a, b) => `<tr><th>${esc(a)}</th><td>${esc(b) || "&nbsp;"}</td></tr>`;
  return page(`Registration card ${r.code}`, `${letterhead(db)}<h2>Guest registration card</h2>
    <table class="card">${row("Reservation", r.code)}${row("Room", `${r.room ?? ""} (${r.room_type})`)}${row("Arrival / departure", `${r.check_in} to ${r.check_out}`)}${row("Adults / children", `${r.adults} / ${r.children}`)}
    ${row("Name", g.name)}${row("Nationality", g.nationality)}${row("Gender", g.gender)}${row("Date of birth", g.date_of_birth)}${row("Address", g.address)}${row("Phone", g.phone)}${row("Email", g.email)}
    ${row("ID type and number", `${g.id_type} ${g.id_number}`.trim())}${row("Passport no. / issue place / issue date / expiry", [g.passport_no, g.passport_issue_place, g.passport_issue_date, g.passport_expiry].filter(Boolean).join(" / "))}
    ${row("Visa no. / type / expiry", [g.visa_no, g.visa_type, g.visa_expiry].filter(Boolean).join(" / "))}${row("Arrived from / next destination", [g.arrived_from, g.next_destination].filter(Boolean).join(" / "))}${row("Purpose of visit", g.purpose_of_visit)}${row("Company / tax ID", [g.company, g.tax_id].filter(Boolean).join(" / "))}</table>
    ${comp.length ? `<h3>Accompanying guests</h3><table class="card">${comp.map((c) => row(`${c.name}${c.relation ? " (" + c.relation + ")" : ""}`, [c.age != null ? `age ${c.age}` : "", c.nationality, c.id_number].filter(Boolean).join(" · "))).join("")}</table>` : ""}
    <p class="small">I confirm the details above are correct and consent to the hotel recording them for registration, safety and legal reporting.</p>
    <div class="sig">${g.signature ? `<img alt="Guest signature" src="${esc(g.signature)}">` : ""}<p>Guest signature${g.consent_at ? ` (consent recorded ${esc(g.consent_at.slice(0, 10))})` : ""}</p></div>`);
}

export function payslipHtml(db, payslipId) {
  const p = db.prepare("SELECT p.*, e.name, e.department, e.job_title, e.bank_account, r.period_start, r.period_end, r.status run_status FROM payslips p JOIN employees e ON e.id = p.employee_id JOIN payroll_runs r ON r.id = p.run_id WHERE p.id = ?").get(payslipId);
  need(p, "Payslip not found", 404, "not_found");
  const m = fmt(db), d = JSON.parse(p.detail), st = p.statutory ? JSON.parse(p.statutory) : null;
  return page(`Payslip ${p.name}`, `${letterhead(db)}<h2>Payslip ${esc(p.period_start)} to ${esc(p.period_end)}${p.run_status === "draft" ? " (DRAFT)" : ""}</h2>
    <table class="meta"><tr><td><b>${esc(p.name)}</b><br>${esc(p.job_title)} · ${esc(p.department)}</td><td>Hours: ${p.regular_hours} regular, ${p.overtime_hours} overtime</td></tr></table>
    <table class="lines"><thead><tr><th>Earnings</th><th class="n">Amount</th></tr></thead><tbody><tr><td>Base pay</td><td class="n">${m(p.base_pay)}</td></tr><tr><td>Overtime</td><td class="n">${m(p.overtime_pay)}</td></tr>
    ${d.components.filter((c) => c.type === "earning").map((c) => `<tr><td>${esc(c.name)}</td><td class="n">${m(c.amount)}</td></tr>`).join("")}<tr class="grand"><td>Gross</td><td class="n">${m(p.gross)}</td></tr></tbody></table>
    <table class="lines"><thead><tr><th>Deductions</th><th class="n">Amount</th></tr></thead><tbody>${d.components.filter((c) => c.type === "deduction").map((c) => `<tr><td>${esc(c.name)}</td><td class="n">${m(c.amount)}</td></tr>`).join("")}
    ${(st?.employee ?? []).map((c) => `<tr><td>${esc(c.name)}</td><td class="n">${m(c.amount)}</td></tr>`).join("")}<tr class="grand"><td>Total deductions</td><td class="n">${m(p.deductions)}</td></tr></tbody></table>
    <table class="totals"><tr class="grand"><td>Net pay</td><td class="n">${m(p.net)}</td></tr></table>
    ${d.warnings.length ? `<p class="small">Notes: ${d.warnings.map(esc).join(" ")}</p>` : ""}${st?.pack ? `<p class="small">Statutory rules: ${esc(st.pack.code)} v${esc(st.pack.version)} (${esc(st.pack.status)})</p>` : ""}`);
}

export function arStatementHtml(db, accountId) {
  const a = db.prepare("SELECT * FROM accounts WHERE id = ?").get(accountId);
  need(a, "Account not found", 404, "not_found");
  const m = fmt(db);
  const rows = db.prepare("SELECT e.*, f.invoice_no FROM ar_entries e JOIN folios f ON f.id = e.folio_id WHERE e.account_id = ? ORDER BY e.issued_on").all(accountId);
  return page(`Statement ${a.name}`, `${letterhead(db)}<h2>Statement of account</h2><p><b>${esc(a.name)}</b><br>${esc(a.address)}${a.tax_id ? `<br>${esc(getSetting(db, "tax_id_label"))}: ${esc(a.tax_id)}` : ""}</p>
    <table class="lines"><thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th class="n">Amount</th><th class="n">Paid</th><th class="n">Outstanding</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.invoice_no)}</td><td>${esc(r.issued_on)}</td><td>${esc(r.due_on)}</td><td class="n">${m(r.amount)}</td><td class="n">${m(r.paid)}</td><td class="n">${m(r.amount - r.paid)}</td></tr>`).join("")}
    <tr class="grand"><td colspan="5">Total outstanding</td><td class="n">${m(rows.reduce((s, r) => s + r.amount - r.paid, 0))}</td></tr></tbody></table>`);
}
