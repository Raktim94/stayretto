# Backlog and work log

Last updated: 2026-12-22, repository state at the commit that adds this file (code state `e86f135`, 133 unit tests and the browser test passing).
Rule for this file: **"done" means built, tested here and pushed. It does not mean verified against a real service, a real hotel or a lawyer.** Each item says what was NOT verified.

## 1. Done (newest first)

| Issue | What was built | Commit |
|---|---|---|
| #20 | Payment schedules on ordinary bookings (instalments, reminders, overdue alert); manager override of one booking's frozen terms with reason; append-only terms log; folio screen cards | e86f135 |
| #26 | Negotiated (contract) rates per account and room type; rate-plan selector on the rate grid; undo of the last bulk edit; optional four-eyes for bulk edits | e86f135 |
| #21 | Companions in the Form C register and CSV; companions on the online pre-check-in page | 4307be3 |
| #17 | Room preferences on the booking page; two connecting rooms booked as a family and kept together by auto-assign | 4307be3 |
| (bug) | Online pre-check-in page rendered fields as "[object HTMLLabelElement]" (never worked): fixed, now covered by the browser test | 4307be3 |
| #27 | Card payment after the bill closed: recorded, flagged, resolvable; per-hotel Stripe keys in hosted mode; design doc for pre-auth and card on file (`docs/PAYMENTS-DESIGN.md`, not built) | e082ca7 |
| #18 | Groups part 2: tentative > quoted > definite; deposit schedules with reminders and optional release; attrition clause; printable quote/contract; per-department master-bill routing; full master bill screen; `.xlsx` rooming list (own reader); re-import that edits matched guests | c446c8c |
| (bug) | `openDb` set the busy timeout after WAL mode (multi-process "database is locked"); bad `.xlsx` answered 500 not 400 | c446c8c |
| #32 | Channex channel-manager adapter: push availability/rates/restrictions (changes only), pull booking revisions, mapping screen, health card, dashboard alert, trigger webhook; multi-process race test including the channel path | 779b8d3 |
| #33 | Metasearch price/availability feed (JSON + XML, own token) | cb84d27 |
| #33 | Multi-room bookings (1 to 4), server-side quote with extras and deposit, languages (en/es/hi/de/fr), display-only currency, deposit link in the confirmation message | 6fde095 |

Schema is at version 29 (migrations 25 to 29 are from this work). Docs updated per change: `CHANGELOG.md`, `docs/API.md`, `docs/SECURITY-REVIEW.md`, `docs/ROADMAP.md` (decisions), README (what is not built, test count).

## 2. Needs a human (cannot be finished by code alone)

1. **Channex test run.** Create a Channex staging account and property, set `CHANNEX_API_KEY` (and leave `CHANNEX_BASE_URL` on staging), map rooms and rates on Channels > Channel manager link, press "Check bookings and send changes now", and fix whatever the real API does differently. Confirm the production base URL with Channex (their docs name `app.channex.io` in one place and `secure.channex.io` in another). Nothing about this adapter is verified until that run.
2. **Stripe test-mode run.** Run the existing payment link, webhook and refund path once in Stripe test mode. Only after that build pre-authorisation and card on file from `docs/PAYMENTS-DESIGN.md`.
3. **Translations.** Have a native speaker review `web/i18n/es.json`, `hi.json`, `de.json`, `fr.json`, then remove `_draft` from each. Until then the booking page shows a draft notice.
4. **Legal wording.** Group contract terms, card-on-file consent text, booking terms: written or reviewed by the hotel's lawyer. The software supplies none.
5. **Real spreadsheets.** Try `.xlsx` rooming lists exported from real Excel, LibreOffice and Numbers; only test-built files have been read so far.
6. **Pilot hotel.** Nobody has used this in a live hotel. Run it beside the current system first (see `docs/PILOT.md`).
7. **Google Hotel Ads / metasearch.** The feed is a generic format. A real integration needs a partner account, Google's own formats and certification.

## 3. Backlog (not built), roughly in priority order

### Booking and channels
- Rate parity checks between the booking page, the channel and the metasearch feed (#33).
- Channex: per-person rate plans (only one base rate per night is sent), per-hotel API keys in hosted mode (one server key today), push of contract rates (decide first whether they should go to channels at all), shorter availability lag (push immediately after a booking instead of on the 60 second tick).
- Other aggregators next to Channex over the same neutral feed.
- Connecting rooms: count rooms not yet assigned when checking that a connected pair is free (today a "free" pair can be taken by an earlier booking at auto-assign time).
- Consent on the public booking page (#21).

### Groups (#18)
- Contract e-signature.
- Group rates that vary by night.
- Splitting one department between master bill and guest bill within a group (today the rule is per department).
- Rooming lists with several sheets.
- Per-guest payment schedules inside a group.
- Automatic posting of the attrition charge (a manager posts it by hand today).

### Rates and bookings (#20, #26)
- Contract rates per rate plan or per occupancy.
- Undo for a single manually added rate rule; arbitrary-order undo of bulk edits (only newest-first today).
- Schedules that cancel unpaid bookings automatically (reminders and an alert only today).
- A terms override that re-runs a deposit already demanded.

### Payments (#27)
- Pre-authorisation and card on file (design only).
- Other gateways (Razorpay, Adyen), card terminals, chargebacks (`charge.dispute.created` should create an issue for the desk).
- Verify the hosted per-hotel key lookup through real host routing.

### Guests and compliance (#21)
- Form C portal filing (only the CSV exists); check the CSV against the actual form layout of the country in use.
- Consent ledger enforcement by a marketing sender (none exists).

### Rooms (#17)
- Overbooking tolerance, room-level availability, keyboard extend and left-edge drag on the calendar.

### Platform
- Staff app is English only; no right-to-left layout.
- Third-party security review, load test, screen-reader test of the booking page and staff app (see `docs/SECURITY-REVIEW.md`).
- Hosted plan: sign-up, billing and operator console.

## 4. How to pick this up

```bash
cd ~/code/nodedr-hotel
git pull
npm test                                   # 133 tests, about 15 seconds
PLAYWRIGHT_DIR=/Users/raktimranjit/code/locafirms.com/node_modules/playwright node e2e/run.mjs   # set SHOTS=<dir> to save screenshots, then look at them
ADMIN_PASSWORD='a-long-password' npm run demo && npm start    # http://127.0.0.1:1996
```

Working rules for this repo: zero runtime dependencies; money in integer minor units; every route declares a permission; every state change calls `audit()`; schema changes are new migrations (bump the version in `test/features.test.js` and `test/platform.test.js` and add DROP statements to the legacy-upgrade test, groups first); tests first; never claim "verified" for something that was not run. Never test against a host with "prod" in its name.
