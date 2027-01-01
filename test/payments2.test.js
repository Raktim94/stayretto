// Payments (#27) part 2: a card payment after the bill closed is recorded and flagged; hosted hotels use their own keys. Stubbed HTTP; never run against Stripe.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setSetting } from "../src/db.js";
import { hotel } from "../test-support/hotel.js";
import { createReservation } from "../src/stays.js";
import { closeFolioIfSettled, postCharge, postPayment } from "../src/billing.js";
import * as sp from "../src/stripe.js";
import { latePayments, resolveLatePayment, stripeEnv } from "../src/stripe.js";
import { dashboard } from "../src/dashboard.js";
import { tenantSlugs } from "../src/tenant.js";

const OWNER = { id: 1, role: "owner" };
const stub = (body) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const sign = (raw, secret, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
const evt = (type, obj) => JSON.stringify({ id: "evt_" + Math.random(), type, data: { object: obj } });
const keep = (fn) => async () => { const k = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_SECRET_KEY__ACME_INN", "STRIPE_WEBHOOK_SECRET__ACME_INN"].map((n) => [n, process.env[n]]); try { await fn(); } finally { for (const [n, v] of k) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } } };

test("a card payment that arrives after the bill closed is recorded, flagged on the dashboard, answered 200, and can be resolved", keep(async () => {
  const { db, s } = hotel(); setSetting(db, "currency", "USD"); setSetting(db, "public_base_url", "https://hotel.example.test");
  process.env.STRIPE_SECRET_KEY = "sk_test_unit"; process.env.STRIPE_WEBHOOK_SECRET = "whsec_unit";
  const r = createReservation(db, OWNER, { room_type_id: s, guest_name: "Late Payer", check_in: "2030-03-04", check_out: "2030-03-05" });
  const link = await sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 5000, description: "Deposit" }, { fetchImpl: stub({ id: "cs_late", url: "https://checkout.stripe.com/x" }) });
  // the bill is settled and closed (a charge, paid in cash) before the guest pays on Stripe
  postCharge(db, OWNER, { folio_id: r.folio_id, dept: "other", description: "Thing", unit_amount: 1000 }); postPayment(db, OWNER, { folio_id: r.folio_id, method: "cash", amount: 1000 }); closeFolioIfSettled(db, r.folio_id);
  assert.equal(db.prepare("SELECT status FROM folios WHERE id = ?").get(r.folio_id).status, "closed");
  const raw = evt("checkout.session.completed", { id: "cs_late", payment_status: "paid", amount_total: 5000, payment_intent: "pi_late" });
  assert.deepEqual(sp.handleStripeWebhook(db, raw, sign(raw, "whsec_unit")), { status: "paid_unposted" }, "no error: Stripe must not keep retrying");
  const row = db.prepare("SELECT status, unposted, provider_ref FROM payment_requests WHERE id = ?").get(link.id);
  assert.deepEqual({ ...row }, { status: "paid", unposted: 1, provider_ref: "pi_late" });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM folio_lines WHERE folio_id = ? AND kind = 'payment' AND method = 'card'").get(r.folio_id).c, 0, "no payment line is forced onto a closed bill");
  assert.equal(latePayments(db).length, 1);
  assert.deepEqual(sp.handleStripeWebhook(db, raw, sign(raw, "whsec_unit")), { status: "already_paid" }, "replay is harmless");
  assert.ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'payment_request.paid_unposted'").get().c === 1);
  assert.match(dashboard(db, OWNER).alerts.map((a) => a.text).join(" "), /1 card payment arrived after the bill was closed/);
  assert.throws(() => resolveLatePayment(db, OWNER, link.id, "x"), /Say what was done/);
  resolveLatePayment(db, OWNER, link.id, "Refunded in the Stripe dashboard");
  assert.equal(latePayments(db).length, 0); assert.doesNotMatch(dashboard(db, OWNER).alerts.map((a) => a.text).join(" "), /arrived after the bill/);
  assert.throws(() => resolveLatePayment(db, OWNER, link.id, "again please"), { code: "conflict" });
  // a normal payment on an open bill is unchanged
  const r2 = createReservation(db, OWNER, { room_type_id: s, guest_name: "On Time", check_in: "2030-03-04", check_out: "2030-03-05" });
  await sp.createStripeLink(db, OWNER, { folio_id: r2.folio_id, amount: 2000, description: "Deposit" }, { fetchImpl: stub({ id: "cs_ok", url: "https://checkout.stripe.com/y" }) });
  const raw2 = evt("checkout.session.completed", { id: "cs_ok", payment_status: "paid", amount_total: 2000, payment_intent: "pi_ok" });
  assert.deepEqual(sp.handleStripeWebhook(db, raw2, sign(raw2, "whsec_unit")), { status: "paid" });
  assert.equal(db.prepare("SELECT unposted FROM payment_requests WHERE external_id = 'cs_ok'").get().unposted, 0);
}));

test("hosted hotels use their own Stripe keys and never the plain ones; a single-hotel install is unchanged", keep(async () => {
  const { db, s } = hotel(); setSetting(db, "currency", "USD"); setSetting(db, "public_base_url", "https://acme.example.test");
  process.env.STRIPE_SECRET_KEY = "sk_operator"; process.env.STRIPE_WEBHOOK_SECRET = "whsec_operator";
  assert.deepEqual(sp.stripeStatus(db), { configured: true, webhook: true, hosted: false });
  tenantSlugs.set(db, "acme-inn");   // this database now belongs to a hosted hotel
  assert.deepEqual(stripeEnv(db), { key: undefined, webhook: undefined, hosted: true, suffix: "ACME_INN" }, "the operator's keys are NOT used for a hosted hotel");
  assert.deepEqual(sp.stripeStatus(db), { configured: false, webhook: false, hosted: true });
  const r = createReservation(db, OWNER, { room_type_id: s, guest_name: "Guest", check_in: "2030-03-04", check_out: "2030-03-05" });
  await assert.rejects(() => sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 1000, description: "x" }, { fetchImpl: stub({}) }), { code: "not_configured" });
  process.env.STRIPE_SECRET_KEY__ACME_INN = "sk_acme"; process.env.STRIPE_WEBHOOK_SECRET__ACME_INN = "whsec_acme";
  let seen; const spy = async (url, init) => { seen = init.headers.authorization; return { ok: true, status: 200, text: async () => JSON.stringify({ id: "cs_acme", url: "https://checkout.stripe.com/z" }) }; };
  await sp.createStripeLink(db, OWNER, { folio_id: r.folio_id, amount: 1000, description: "x" }, { fetchImpl: spy });
  assert.equal(seen, "Bearer sk_acme", "the hotel's own key signs the request");
  const raw = evt("checkout.session.completed", { id: "cs_acme", payment_status: "paid", amount_total: 1000, payment_intent: "pi" });
  assert.throws(() => sp.handleStripeWebhook(db, raw, sign(raw, "whsec_operator")), { code: "bad_signature" }, "the operator's webhook secret does not validate a hotel's events");
  assert.deepEqual(sp.handleStripeWebhook(db, raw, sign(raw, "whsec_acme")), { status: "paid" });
}));
