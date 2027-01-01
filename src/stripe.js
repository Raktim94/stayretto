// Stripe gateway adapter (#27): hosted payment link (Checkout Session), signed webhook, refunds. The secret key and the webhook secret come from the
// environment (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET) and are never stored in the database. Card data never touches this software: the guest pays on Stripe's page.
// THIS ADAPTER HAS NOT BEEN RUN AGAINST STRIPE (not even test mode). It is unit-tested against stubbed HTTP written from Stripe's public documentation.
import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError, audit, getSetting, int, need, tx } from "./db.js";
import { safeFetch } from "./safefetch.js";
import { createPaymentRequest } from "./finance.js";
import { postPayment } from "./billing.js";
import { currencyDigits } from "./docs.js";
import { envSuffix, tenantSlugs } from "./tenant.js";

const api = () => process.env.STRIPE_API_BASE || "https://api.stripe.com/v1"; // STRIPE_API_BASE exists for tests against a local stand-in server
/**
 * Keys come from the environment only. On a single-hotel install: STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. In hosted mode each hotel uses its OWN pair,
 * STRIPE_SECRET_KEY__<HOTEL> and STRIPE_WEBHOOK_SECRET__<HOTEL> (the hotel's address upper-cased, other characters as _), and never the plain names: a guest's
 * card payment must not land in another hotel's (or the operator's) Stripe account.
 */
export function stripeEnv(db) {
  const slug = db ? tenantSlugs.get(db) : null;
  if (!slug) return { key: process.env.STRIPE_SECRET_KEY, webhook: process.env.STRIPE_WEBHOOK_SECRET, hosted: false };
  const sfx = envSuffix(slug);
  return { key: process.env[`STRIPE_SECRET_KEY__${sfx}`], webhook: process.env[`STRIPE_WEBHOOK_SECRET__${sfx}`], hosted: true, suffix: sfx };
}
export const stripeStatus = (db) => { const e = stripeEnv(db); return { configured: !!e.key, webhook: !!e.webhook, hosted: e.hosted }; };

async function call(db, path, form, fetchImpl, extraHeaders = {}) {
  const key = stripeEnv(db).key;
  need(key, "Stripe is not configured on this server (STRIPE_SECRET_KEY)", 503, "not_configured");
  const res = await fetchImpl(`${api()}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded", ...extraHeaders }, body: new URLSearchParams(form).toString() });
  let body = {}; try { body = JSON.parse(await res.text()); } catch { /* not json */ }
  if (!res.ok) throw new AppError(`Stripe: ${String(body?.error?.message ?? `HTTP ${res.status}`).slice(0, 200)}`, 502, "gateway_error");
  return body;
}

/** Create a Checkout Session for an amount on an open folio and remember it as a pending payment request. Returns { id, url }. */
export async function createStripeLink(db, user, { folio_id, amount, description }, { fetchImpl = safeFetch } = {}) {
  need(db.prepare("SELECT 1 FROM folios WHERE id = ? AND status = 'open'").get(folio_id), "Open folio not found", 404, "not_found");
  need(typeof description === "string" && description.trim(), "A description is required (the guest sees it on the payment page)");
  const currency = (getSetting(db, "currency") || "USD").toUpperCase(), digits = currencyDigits(currency);
  let amt = int(amount, "amount", { min: 1 });
  if (digits === 3) amt = Math.round(amt / 10) * 10; // Stripe wants three-decimal currencies in multiples of 10 minor units
  need(amt > 0, "amount is too small");
  const base = (getSetting(db, "public_base_url") || "").replace(/\/$/, "");
  need(base, "Set the hotel's public web address first (Channels & messages); Stripe needs somewhere to send the guest afterwards");
  const s = await call(db, "/checkout/sessions", { mode: "payment", success_url: `${base}/?payment=success`, cancel_url: `${base}/?payment=cancelled`, "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": currency.toLowerCase(), "line_items[0][price_data][unit_amount]": String(amt), "line_items[0][price_data][product_data][name]": description.trim().slice(0, 200),
    "metadata[folio_id]": String(folio_id), "payment_intent_data[metadata][folio_id]": String(folio_id) }, fetchImpl);
  need(s.id && s.url, "Stripe answered without a payment link", 502, "gateway_error");
  const id = createPaymentRequest(db, user, { folio_id, provider: "stripe", amount: amt, link: s.url, external_id: s.id });
  return { id, url: s.url };
}

function verify(db, raw, header) {
  const secret = stripeEnv(db).webhook;
  need(secret, "The Stripe webhook is not configured (STRIPE_WEBHOOK_SECRET)", 503, "not_configured");
  const parts = String(header ?? "").split(",").map((p) => p.trim().split("="));
  const t = parts.find(([k]) => k === "t")?.[1], sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  const bad = () => new AppError("Invalid signature", 401, "bad_signature");
  if (!t || !sigs.length || !Number.isFinite(Number(t)) || Math.abs(Date.now() / 1000 - Number(t)) > 300) throw bad();
  const want = createHmac("sha256", secret).update(`${t}.${raw}`).digest();
  if (!sigs.some((s) => { const g = Buffer.from(s, "hex"); return g.length === want.length && timingSafeEqual(g, want); })) throw bad();
}

/** Handle a Stripe event (the raw body and the Stripe-Signature header). Unknown events and sessions are acknowledged and ignored. */
export function handleStripeWebhook(db, raw, header) {
  verify(db, raw, header);
  let evt; try { evt = JSON.parse(raw); } catch { throw new AppError("Body must be JSON"); }
  const obj = evt?.data?.object ?? {};
  if (evt.type !== "checkout.session.completed" && evt.type !== "checkout.session.expired") return { status: "ignored" };
  return tx(db, () => {
    const req = db.prepare("SELECT * FROM payment_requests WHERE external_id = ? AND provider = 'stripe'").get(String(obj.id ?? ""));
    if (!req) return { status: "ignored" };
    if (evt.type === "checkout.session.expired") { if (req.status === "pending") db.prepare("UPDATE payment_requests SET status = 'cancelled' WHERE id = ?").run(req.id); return { status: "cancelled" }; }
    if (req.status === "paid") return { status: "already_paid" };
    if (obj.payment_status !== "paid") return { status: "pending" };
    need(obj.amount_total === req.amount, `Amount mismatch: expected ${req.amount}, Stripe says ${obj.amount_total}`, 409, "amount_mismatch");
    // the guest already paid at Stripe. If the bill was closed meanwhile it cannot take a payment line: record the money, flag it for the desk, and answer 200 (an error would only make Stripe retry)
    const open = db.prepare("SELECT 1 FROM folios WHERE id = ? AND status = 'open'").get(req.folio_id);
    if (open) postPayment(db, null, { folio_id: req.folio_id, method: "card", amount: req.amount, ref: `pay:${req.external_id}` });
    db.prepare("UPDATE payment_requests SET status = 'paid', paid_at = ?, provider_ref = ?, unposted = ? WHERE id = ?").run(new Date().toISOString(), String(obj.payment_intent ?? ""), open ? 0 : 1, req.id);
    if (!open) { audit(db, null, "payment_request.paid_unposted", "payment_request", req.id, { provider: "stripe", amount: req.amount, folio_id: req.folio_id }); return { status: "paid_unposted" }; }
    audit(db, null, "payment_request.paid", "payment_request", req.id, { provider: "stripe", amount: req.amount });
    return { status: "paid" };
  });
}

/** A late payment has been dealt with by hand (refunded outside the system, or credited). The note says how. */
export function resolveLatePayment(db, user, id, note) {
  const r = db.prepare("SELECT * FROM payment_requests WHERE id = ? AND unposted = 1").get(id);
  need(r, "No such late payment", 404, "not_found");
  need(!r.resolved_at, "Already resolved", 409, "conflict");
  need(typeof note === "string" && note.trim().length >= 3, "Say what was done (for example: refunded in the Stripe dashboard)");
  db.prepare("UPDATE payment_requests SET resolved_at = ?, resolved_note = ? WHERE id = ?").run(new Date().toISOString(), note.trim().slice(0, 300), id);
  audit(db, user?.id, "payment_request.resolved", "payment_request", id, { note: note.trim().slice(0, 300) });
  return { id, resolved: true };
}

/** Card payments that arrived after the bill closed and still need someone's attention. */
export const latePayments = (db) => db.prepare("SELECT p.id, p.amount, p.paid_at, p.folio_id, f.invoice_no FROM payment_requests p JOIN folios f ON f.id = p.folio_id WHERE p.unposted = 1 AND p.resolved_at IS NULL ORDER BY p.id").all();

/** Refund part or all of a Stripe payment made through a link. The folio must still be open; the refund shows as a negative payment. */
export async function refundStripePayment(db, user, requestId, { amount }, { fetchImpl = safeFetch } = {}) {
  const req = db.prepare("SELECT * FROM payment_requests WHERE id = ? AND provider = 'stripe'").get(requestId);
  need(req, "Payment request not found", 404, "not_found");
  need(req.status === "paid" && req.provider_ref, "Only a paid Stripe payment can be refunded", 409, "conflict");
  const amt = int(amount, "amount", { min: 1 });
  if (amt > req.amount - req.refunded) throw new AppError(`At most ${req.amount - req.refunded} can still be refunded on this payment`, 409, "refund_exceeds_payment");
  need(db.prepare("SELECT 1 FROM folios WHERE id = ? AND status = 'open'").get(req.folio_id), "The bill is already closed. Issue a credit note first, then refund outside this screen.", 409, "folio_closed");
  const r = await call(db, "/refunds", { payment_intent: req.provider_ref, amount: String(amt) }, fetchImpl, { "idempotency-key": `hotel-refund-${req.id}-${req.refunded}-${amt}` });
  return tx(db, () => {
    postPayment(db, user, { folio_id: req.folio_id, method: "refund", amount: -amt, ref: `refund:${r.id}` });
    db.prepare("UPDATE payment_requests SET refunded = refunded + ? WHERE id = ?").run(amt, req.id);
    audit(db, user?.id, "payment_request.refund", "payment_request", req.id, { amount: amt, stripe_refund: r.id });
    return { refunded: req.refunded + amt, stripe_refund: r.id };
  });
}
