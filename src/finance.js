// Credit notes, discounts, cashier shifts, city ledger (direct bill / accounts receivable), payment-gateway webhooks.
import { can } from "./auth.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError, addDays, audit, businessDate, getSetting, int, need, nextCounter, tx } from "./db.js";
import { closeFolioIfSettled, folioBalance, postPayment, splitTax, taxRuleFor, isInterState } from "./billing.js";

const MANAGER_ROLES = ["owner", "manager"];

// ---- discounts ----
export function postDiscount(db, user, { folio_id, description, amount, reason, tax_dept = "room" }) {
  return tx(db, () => {
    const f = db.prepare("SELECT * FROM folios WHERE id = ?").get(folio_id);
    need(f, "Folio not found", 404, "not_found");
    need(f.status === "open", "Folio is closed", 409, "folio_closed");
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required for a discount");
    const amt = int(amount, "amount", { min: 1 });
    const gross = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'charge' AND amount > 0 THEN amount ELSE 0 END), 0) g FROM folio_lines WHERE folio_id = ?").get(folio_id).g;
    if (!MANAGER_ROLES.includes(user?.role) && !can(user, "approve")) {
      const limit = Number(getSetting(db, "discount_limit_bp"));
      need(amt * 10000 <= gross * limit, `Discounts above ${limit / 100}% of the bill need a manager`, 403, "approval_required");
    }
    need(amt <= gross, "A discount cannot exceed the charges on the folio", 400);
    const rule = taxRuleFor(db, tax_dept, amt);
    const tax = rule ? Math.round((amt * rule.rate_bp) / 10000) : 0;
    const detail = rule ? splitTax(db, rule, tax, isInterState(db, folio_id)).map((c) => ({ ...c, amount: -c.amount })) : [];
    const id = Number(db.prepare(
      `INSERT INTO folio_lines (folio_id, kind, business_date, dept, description, qty, amount, tax, tax_rate_bp, posted_by, created_at, tax_detail)
       VALUES (?, 'charge', ?, 'discount', ?, 1, ?, ?, ?, ?, ?, ?)`).run(folio_id, businessDate(db), `DISCOUNT: ${description || "Discount"} (${reason.trim()})`, -amt, -tax,
      rule?.rate_bp ?? 0, user?.id ?? null, new Date().toISOString(), detail.length ? JSON.stringify(detail) : "").lastInsertRowid);
    audit(db, user?.id, "folio.discount", "folio", folio_id, { line: id, amount: amt, reason });
    return id;
  });
}

// ---- credit notes ----
export function createCreditNote(db, user, { folio_id, amount, description, reason, tax_dept = "room" }) {
  return tx(db, () => {
    const f = db.prepare("SELECT * FROM folios WHERE id = ?").get(folio_id);
    need(f, "Folio not found", 404, "not_found");
    need(f.status === "closed" && f.invoice_no, "Credit notes apply to invoiced (closed) folios; reverse the line on an open folio instead", 409, "conflict");
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required");
    const amt = int(amount, "amount", { min: 1 });
    const rule = taxRuleFor(db, tax_dept, amt);
    const tax = rule ? Math.round((amt * rule.rate_bp) / 10000) : 0;
    const invoiced = db.prepare("SELECT COALESCE(SUM(amount + tax), 0) t FROM folio_lines WHERE folio_id = ? AND kind = 'charge'").get(folio_id).t;
    const credited = db.prepare("SELECT COALESCE(SUM(amount + tax), 0) t FROM credit_notes WHERE folio_id = ?").get(folio_id).t;
    need(credited + amt + tax <= invoiced, `Credit notes cannot exceed the invoice total (${invoiced}); already credited ${credited}`, 409, "exceeds_invoice");
    const number = getSetting(db, "credit_note_prefix") + String(nextCounter(db, "credit_note_counter")).padStart(6, "0");
    const detail = rule ? splitTax(db, rule, tax, isInterState(db, folio_id)) : [];
    const id = Number(db.prepare(
      `INSERT INTO credit_notes (number, folio_id, invoice_no, description, amount, tax, tax_detail, reason, business_date, user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(number, folio_id, f.invoice_no, description || "Credit note", amt, tax, detail.length ? JSON.stringify(detail) : "", reason.trim(),
      businessDate(db), user?.id ?? null, new Date().toISOString()).lastInsertRowid);
    audit(db, user?.id, "credit_note.create", "credit_note", id, { number, folio_id, amount: amt, tax });
    return { id, number, total: amt + tax };
  });
}

// ---- cashier shifts ----
export function currentShift(db, userId) {
  return db.prepare("SELECT * FROM cashier_shifts WHERE user_id = ? AND closed_at IS NULL").get(userId) ?? null;
}
export function openShift(db, user, openingCash = 0) {
  return tx(db, () => {
    need(!currentShift(db, user.id), "You already have an open shift", 409, "conflict");
    const id = Number(db.prepare("INSERT INTO cashier_shifts (user_id, opened_at, opening_cash, business_date) VALUES (?, ?, ?, ?)").run(user.id, new Date().toISOString(), int(openingCash, "opening_cash"), businessDate(db)).lastInsertRowid);
    audit(db, user.id, "shift.open", "cashier_shift", id);
    return id;
  });
}
export function shiftTotals(db, userId, from, to) {
  return db.prepare("SELECT method, SUM(amount) total, COUNT(*) n FROM folio_lines WHERE kind = 'payment' AND posted_by = ? AND created_at >= ? AND created_at <= ? GROUP BY method").all(userId, from, to);
}
export function closeShift(db, user, { counted_cash, notes = "" }) {
  return tx(db, () => {
    const s = currentShift(db, user.id);
    need(s, "You have no open shift", 409, "conflict");
    const now = new Date().toISOString();
    const totals = shiftTotals(db, user.id, s.opened_at, now);
    const cash = totals.find((t) => t.method === "cash")?.total ?? 0;
    const expected = s.opening_cash + cash;
    const counted = int(counted_cash, "counted_cash");
    db.prepare("UPDATE cashier_shifts SET closed_at = ?, counted_cash = ?, expected_cash = ?, variance = ?, notes = ? WHERE id = ?").run(now, counted, expected, counted - expected, String(notes).slice(0, 500), s.id);
    audit(db, user.id, "shift.close", "cashier_shift", s.id, { expected, counted, variance: counted - expected });
    return { id: s.id, opened_at: s.opened_at, closed_at: now, opening_cash: s.opening_cash, payments: totals, expected_cash: expected, counted_cash: counted, variance: counted - expected };
  });
}
export function requireShiftIfEnabled(db, user) {
  if (getSetting(db, "require_shift") === "1") need(currentShift(db, user.id), "Open your cashier shift before taking payments", 409, "shift_required");
}

// ---- accounts and city ledger ----
export function createAccount(db, user, b) {
  need(typeof b.name === "string" && b.name.trim(), "name is required");
  const id = Number(db.prepare("INSERT INTO accounts (name, type, tax_id, address, email, phone, credit_limit, terms_days, commission_bp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(b.name.trim(), b.type ?? "corporate", b.tax_id ?? "", b.address ?? "", b.email ?? "", b.phone ?? "", int(b.credit_limit ?? 0, "credit_limit"), int(b.terms_days ?? 30, "terms_days"), int(b.commission_bp ?? 0, "commission_bp", { max: 10000 })).lastInsertRowid);
  audit(db, user?.id, "account.create", "account", id);
  return id;
}

/** Move a folio's balance to the guest's company/agent account (direct billing). The folio is then settled and invoiced. */
export function directBill(db, user, folioId) {
  return tx(db, () => {
    const f = db.prepare("SELECT f.*, r.account_id FROM folios f LEFT JOIN reservations r ON r.id = f.reservation_id WHERE f.id = ?").get(folioId);
    need(f, "Folio not found", 404, "not_found");
    need(f.status === "open", "Folio is closed", 409, "folio_closed");
    need(f.account_id, "This reservation has no company or agent account attached", 409, "no_account");
    const acct = db.prepare("SELECT * FROM accounts WHERE id = ? AND active = 1").get(f.account_id);
    need(acct, "Account is inactive", 409, "conflict");
    const balance = folioBalance(db, folioId);
    need(balance > 0, "Nothing to bill: the folio balance is not positive", 409, "conflict");
    if (acct.credit_limit > 0) {
      const outstanding = db.prepare("SELECT COALESCE(SUM(amount - paid), 0) o FROM ar_entries WHERE account_id = ?").get(acct.id).o;
      if (outstanding + balance > acct.credit_limit) throw new AppError(`Account credit limit ${acct.credit_limit} would be exceeded (outstanding ${outstanding})`, 402, "credit_limit");
    }
    postPayment(db, user, { folio_id: folioId, method: "city_ledger", amount: balance, ref: `ar:${folioId}` });
    const invoice = closeFolioIfSettled(db, folioId);
    const today = businessDate(db);
    const entryId = Number(db.prepare("INSERT INTO ar_entries (account_id, folio_id, amount, issued_on, due_on) VALUES (?, ?, ?, ?, ?)").run(acct.id, folioId, balance, today, addDays(today, acct.terms_days)).lastInsertRowid);
    audit(db, user?.id, "ar.direct_bill", "folio", folioId, { account: acct.name, amount: balance });
    return { entry_id: entryId, invoice_no: invoice, amount: balance, due_on: addDays(today, acct.terms_days) };
  });
}

export function receiveArPayment(db, user, entryId, { amount, method, reference = "" }) {
  return tx(db, () => {
    const e = db.prepare("SELECT * FROM ar_entries WHERE id = ?").get(entryId);
    need(e, "Entry not found", 404, "not_found");
    const amt = int(amount, "amount", { min: 1 });
    need(typeof method === "string" && method, "method is required");
    need(e.paid + amt <= e.amount, `Payment exceeds the outstanding ${e.amount - e.paid}`, 409, "overpayment");
    db.prepare("INSERT INTO ar_payments (entry_id, amount, method, reference, business_date, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(entryId, amt, method, String(reference).slice(0, 100), businessDate(db), user?.id ?? null, new Date().toISOString());
    db.prepare("UPDATE ar_entries SET paid = paid + ? WHERE id = ?").run(amt, entryId);
    audit(db, user?.id, "ar.payment", "ar_entry", entryId, { amount: amt, method });
    return { outstanding: e.amount - e.paid - amt };
  });
}

export function arAging(db) {
  const today = Date.parse(businessDate(db) + "T00:00:00Z");
  const rows = db.prepare(
    `SELECT e.id, e.account_id, a.name account, f.invoice_no, e.amount, e.paid, e.issued_on, e.due_on FROM ar_entries e
     JOIN accounts a ON a.id = e.account_id JOIN folios f ON f.id = e.folio_id WHERE e.amount > e.paid ORDER BY e.due_on`).all();
  const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
  const entries = rows.map((r) => {
    const out = r.amount - r.paid, late = Math.floor((today - Date.parse(r.due_on + "T00:00:00Z")) / 86400000);
    const b = late <= 0 ? "current" : late <= 30 ? "d1_30" : late <= 60 ? "d31_60" : late <= 90 ? "d61_90" : "d90_plus";
    buckets[b] += out;
    return { ...r, outstanding: out, days_overdue: Math.max(0, late), bucket: b };
  });
  return { as_of: businessDate(db), buckets, total_outstanding: Object.values(buckets).reduce((a, b) => a + b, 0), entries };
}

/** Agent/company commission on room revenue of their bookings (for accounts with a commission rate). */
export function commissionReport(db, from, to) {
  return db.prepare(
    `SELECT a.id account_id, a.name, a.commission_bp, COALESCE(SUM(l.amount), 0) room_revenue, ROUND(COALESCE(SUM(l.amount), 0) * a.commission_bp / 10000.0) commission
     FROM accounts a JOIN reservations r ON r.account_id = a.id JOIN folios f ON f.reservation_id = r.id
     JOIN folio_lines l ON l.folio_id = f.id AND l.kind = 'charge' AND l.dept = 'room' AND l.business_date BETWEEN ? AND ?
     WHERE a.commission_bp > 0 GROUP BY a.id ORDER BY commission DESC`).all(from, to);
}

// ---- payment gateway webhook (provider-neutral, HMAC-SHA256 over the raw body) ----
export function createPaymentRequest(db, user, { folio_id, provider, amount, link = "", external_id }) {
  need(db.prepare("SELECT 1 FROM folios WHERE id = ? AND status = 'open'").get(folio_id), "Open folio not found", 404, "not_found");
  need(typeof provider === "string" && provider, "provider is required");
  need(typeof external_id === "string" && external_id, "external_id (the gateway's payment or link id) is required");
  const id = Number(db.prepare("INSERT INTO payment_requests (folio_id, provider, amount, link, external_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(folio_id, provider, int(amount, "amount", { min: 1 }), link, external_id, new Date().toISOString()).lastInsertRowid);
  audit(db, user?.id, "payment_request.create", "payment_request", id);
  return id;
}

export function handlePaymentWebhook(db, rawBody, signatureHex) {
  const secret = getSetting(db, "payment_webhook_secret");
  need(secret, "Payment webhook is not configured", 503, "not_configured");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(String(signatureHex ?? ""), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AppError("Invalid signature", 401, "bad_signature");
  let evt;
  try { evt = JSON.parse(rawBody); } catch { throw new AppError("Body must be JSON"); }
  need(typeof evt.external_id === "string", "external_id is required");
  return tx(db, () => {
    const req = db.prepare("SELECT * FROM payment_requests WHERE external_id = ?").get(evt.external_id);
    need(req, "Unknown payment request", 404, "not_found");
    if (req.status === "paid") return { status: "already_paid" };
    if (evt.status !== "paid") { db.prepare("UPDATE payment_requests SET status = ? WHERE id = ?").run(evt.status === "failed" ? "failed" : req.status, req.id); return { status: evt.status ?? "ignored" }; }
    if (evt.amount != null) need(evt.amount === req.amount, `Amount mismatch: expected ${req.amount}`, 409, "amount_mismatch");
    postPayment(db, null, { folio_id: req.folio_id, method: req.provider, amount: req.amount, ref: `pay:${req.external_id}` });
    db.prepare("UPDATE payment_requests SET status = 'paid', paid_at = ? WHERE id = ?").run(new Date().toISOString(), req.id);
    audit(db, null, "payment_request.paid", "payment_request", req.id);
    return { status: "paid" };
  });
}
