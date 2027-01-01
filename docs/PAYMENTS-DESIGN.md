# Pre-authorisation and card on file: design (not implemented)

Status: **design only.** Nothing in this document is built. Card payments today are Stripe Checkout payment links, a signed webhook and refunds
(`src/stripe.js`, never run against Stripe, stub-tested). This document records how the rest should be built so that it can be tested honestly, and
why it was not built now: every part of it needs a real Stripe account in test mode, and nobody has run even the existing adapter there yet.

## Rules that do not change

- Card numbers, expiry dates and CVCs never reach this software, its database, its logs or its backups. The guest types them on Stripe's own page or
  element. The software only ever stores Stripe identifiers (`cus_...`, `pm_...`, `pi_...`). That keeps the hotel at the lightest PCI scope (SAQ A);
  anything that puts a card number on our page (a self-built form, a terminal that sends the number to us) changes that and is out of scope.
- Keys come from the environment (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`; hosted hotels use `..._KEY__<HOTEL>`), never from the database.
- Money is integer minor units. Folio lines stay append-only; a mistake is a reversal.

## 1. Card on file

Goal: keep a guest's card so the hotel can charge incidentals or a no-show fee later.

Flow: from a booking (or the public confirmation) create a Stripe **Checkout Session in `setup` mode** (customer created or reused). Stripe's webhook
`checkout.session.completed` (mode `setup`) gives a SetupIntent whose `payment_method` is stored on the booking as `pm_...` with brand, last four digits
and expiry month/year (these are display values Stripe returns; the full number is never available).

Data: `guest_cards(id, guest_id, customer_id, payment_method_id, brand, last4, exp_month, exp_year, consent_at, consent_text, created_at, revoked_at)`.
`consent_text` is the exact wording the guest agreed to (what may be charged, when). Charging without recorded consent is refused by the code, not by policy.

Charging: a staff action "charge card on file" creates a PaymentIntent (`off_session=true`, `confirm=true`, idempotency key = booking + purpose + amount).
Outcomes: `succeeded` posts a card payment line on the folio; `requires_action` or a decline posts nothing and tells the desk to contact the guest;
the result is never assumed from the HTTP answer alone: the webhook (`payment_intent.succeeded`, `payment_intent.payment_failed`) is the source of truth.
Who may do it: managers by default (`folio.reverse`-level), every charge audited with amount, reason and the consent id it relies on.
Deleting: "forget this card" detaches the payment method at Stripe and sets `revoked_at`; erasing a guest does the same.

## 2. Pre-authorisation (hold)

Goal: hold an amount at check-in (incidentals, deposit) and capture the real amount at check-out.

Flow: PaymentIntent with `capture_method=manual` (from the card on file, or by a payment link in setup+hold form). Stored as `card_holds(id, folio_id, payment_intent_id, amount, status, expires_at, ...)`.
At check-out: capture up to the held amount (`amount_to_capture`), the folio gets one card payment line for what was captured, the rest is released by Stripe.
To capture more than held is a new charge, not a capture. Holds expire (about 7 days for most card types, less for some); the screen shows the expiry
and the night audit alerts for a hold that will expire before the departure date. A hold is not money: it must not appear as a payment on the folio
until captured, and the folio balance must not treat it as paid.

## 3. Failure cases the tests must cover (against Stripe test mode, not stubs)

- 3-D Secure / `requires_action` on a card-on-file charge; decline; insufficient funds; expired card; card removed at Stripe.
- Webhook delivered twice, late, or out of order (capture event before the authorisation event).
- Capture after the hold expired; capture of more than held; partial capture; refund after capture.
- Bill closed before the capture arrives (the existing "payment after close" path: recorded and flagged, not refused).
- Currency with zero or three decimals; amount rounding.
- Hosted mode: two hotels, two Stripe accounts, an event for hotel A delivered to hotel B's webhook.

## 4. What is needed before building

1. A Stripe account in test mode, and one real run of the existing Checkout link + webhook + refund path (see #27). Until then every further piece would be unverified on top of unverified.
2. A decision on terminals (a physical card terminal is a separate integration with its own certification) and on other gateways (Razorpay, Adyen, ...).
3. Legal wording for the card-on-file consent, written or reviewed by the hotel's adviser. This software supplies none.
4. Chargebacks: a webhook (`charge.dispute.created`) creating an issue for the desk is small and should come with the first real run.
