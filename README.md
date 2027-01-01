<div align="center">

<img src="web/stayretto-logo.png" alt="StayRetto logo" width="120">

# StayRetto

**Hotel management software by [Raktim Ranjit](https://www.raktimranjit.com/)**

Designed, built and maintained by **Raktim Ranjit**.

</div>

[![tests](https://github.com/Raktim94/stayretto/actions/workflows/ci.yml/badge.svg)](https://github.com/Raktim94/stayretto/actions/workflows/ci.yml)
![licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-blue)
![node: 22.13+](https://img.shields.io/badge/node-%E2%89%A522.13-green)
![dependencies: none](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)
![status: pre-release](https://img.shields.io/badge/status-pre--release-orange)

**Run your whole hotel from one open-source system: rooms, guest billing, restaurant and staff payroll in a single ledger.**

Small hotels and guest houses usually stitch together a booking tool, a restaurant till, a payroll spreadsheet and a notebook for housekeeping. Charges get re-typed, rooms get sold twice and month-end never matches. StayRetto keeps everything in one database, so the bill, the restaurant check, the payslip and the report always agree. It takes bookings with no internet, and has no per-room or per-user fee.

**[Try it in two minutes](#try-it-in-two-minutes)** · **[Website](https://hotel.nodedr.com)** · **[What works](#what-works-today)** · **[What is not built](#what-is-not-built-read-before-you-adopt)** · **[Docs](#documentation)** · **[Roadmap](docs/ROADMAP.md)**

> **Status: version 0.2, pre-release.** It is built and tested (133 automated tests, plus a browser test of every screen) but **has not been run in a live hotel**, has **no certified connection to booking sites**, takes **no card payments**, and its tax and payroll **country packs are drafts that need a local accountant's review**. Read [what is not built](#what-is-not-built-read-before-you-adopt), and run it beside your current system first.

![Short demo: book a guest, check in, open the folio and post a charge](docs/demo.gif)
*Book, check in and post a charge, recorded from the running app with demo data (12 seconds).*

![Front desk: new reservation, night audit and cashier shift](docs/screenshots/01-front-desk.webp)
*Front desk. Demo data.*

## Try it in two minutes

Requires **Node.js 22.13 or newer**; no other dependencies.

```bash
git clone https://github.com/Raktim94/stayretto.git
cd stayretto
ADMIN_PASSWORD='choose-a-long-password' npm run init
npm start
```

Open <http://127.0.0.1:1996> and sign in as `owner`. Use `npm run demo` instead of `init` to load a fictional hotel. Docker files and a systemd unit are included but **not yet verified end to end**; see [docs/OPERATIONS.md](docs/OPERATIONS.md).

## What works today

Every row is covered by an automated test or was exercised in the browser test. Numbers refer to what the test suite asserts.

| Area | What you can do |
|------|-----------------|
| **Hotel layout** | The owner draws the hotel: **floors, rooms placed on a grid, corridors, stairs, lift, restaurant and other spaces**, room-type colours, a quick-start generator ("3 floors of 8 rooms"), bulk add (201 to 212), drag and drop or arrow keys, a live **floor map** coloured by occupancy and cleaning state. Removing a room keeps its history; the system refuses any change that would oversell a night or move a room from under a guest. |
| **Reservations** | Room types, per-night availability, booking, **modify** (dates, type, guests), **extend or shorten** a stay, **room move**, **no-show** with fee, cancellation with fee and deposit refund, walk-in (book and check in at once). Booking and availability check run in one transaction, so **the last room cannot be sold twice**. |
| **Rates** | Seasonal rate rules by date range and weekday, **rate plans** (for example non-refundable at -10%), **restrictions** (minimum/maximum stay, closed to arrival, closed to departure, stop sell), per-night prices, rate lock at booking. |
| **Billing** | Folios and split folios; append-only lines (database-enforced), corrections by reversal with a reason; **credit notes** with their own numbers; **discounts** with a front-desk limit and manager approval; optional service charge; gapless invoice numbers; **printable tax invoice** with your tax ID, SAC/HSN code and **tax split into named parts** (for example CGST + SGST, or IGST for guests from another state). |
| **Money handling** | **Cashier shifts** with expected-versus-counted cash; **company and agent accounts** with direct billing, credit limits, payment terms, **receivables ageing**, statements and commission reports; payment-gateway webhook (signed, idempotent). |
| **Night audit** | Posts each night's rate once, blocks while restaurant orders are open, moves the business date, queues pre-arrival messages and an availability update. |
| **Guests** | Profiles with search and stay history, registration fields (passport, visa, nationality...), VIP and do-not-book flags, **registration card**, **foreign-guest register export (CSV)**, data export and **erasure** with safeguards, retention list. |
| **Housekeeping** | Room board, daily **cleaning task list** generated from occupancy, assignment, do-not-disturb, **maintenance work orders** that can take a room out of order and release it, **lost and found** linked to the last guest. |
| **Restaurant** | Tables, menu **options**, kitchen and bar tickets by station, voids, **split bills**, table moves, optional discount and service charge, charge to room (verified against the in-house guest, with a credit limit), receipts and kitchen tickets for printing, **stock, recipes and cost of goods**. |
| **Staff and payroll** | Employees (monthly or hourly), attendance with overnight shifts, daily overtime, unpaid leave, allowances and deductions, roster, **country packs** for statutory deductions (engine and a draft India pack), payslips, bank-transfer CSV, draft-then-finalize runs that lock. |
| **Reports** | Occupancy, ADR, RevPAR, **TRevPAR, GOPPAR**, revenue and tax by department, bookings by source, pickup, manager's flash, labour cost share; **CSV exports** (invoices with tax columns, payments, credit notes, guest register, audit log, bank file). |
| **Distribution** | **iCal** publish and read (interim, availability only), a **signed webhook link for a channel manager**, a public **booking page**, guest **pre-check-in** with signature and consent, guest **messages** (click-to-send links, or a provider webhook). |
| **Security and operations** | Six built-in roles plus **custom roles** from a permission matrix; **four-eyes approvals** (discounts, reversals, rate overrides, tax rules, payroll finalize); **two-factor sign-in** (TOTP); persisted, bounded **login throttling** with hashing off the event loop; **session screen** with sign-out-everywhere, idle timeout and new-device alert; Secure cookies behind HTTPS; CSRF header; strict CSP; **SSRF-guarded** webhooks and calendar feeds; **tamper-evident audit log** (append-only, hash chain); **encrypted, masked identity data** with audited reveal and retention purge; **verified, restore-tested, optionally encrypted backups** with off-site copy and a dashboard health alert; **time zone, scheduled night audit** with a pre-audit checklist and guarded reopen; online bookings as 15-minute holds with optional Turnstile; health endpoints and graceful shutdown; schema migrations; OpenAPI description; **multi-hotel hosted mode** (one isolated database per hotel, per-hotel throttles). Review status and gaps: [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md). |

More screens: [floor plan editor](docs/screenshots/13-floor-plan.webp) · [live floor map](docs/screenshots/14-floor-map.webp) · [folio](docs/screenshots/07-folio.webp) · [guests](docs/screenshots/08-guests.webp) · [housekeeping tasks](docs/screenshots/12-cleaning-tasks.webp) · [restaurant](docs/screenshots/03-restaurant.webp) · [accounts](docs/screenshots/09-accounts.webp) · [channels and messages](docs/screenshots/10-channels.webp) · [public booking page](docs/screenshots/11-public-booking.webp) · [reports](docs/screenshots/05-reports.webp) · [setup](docs/screenshots/06-setup.webp)

## What is not built (read before you adopt)

- **Security work is in progress, not finished.** Phase 0 of the audit is implemented and unit-tested, but nothing has had a third-party penetration test. Known gaps are listed per item in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md): no CAPTCHA beyond an optional Turnstile hook (untested against Cloudflare), backups reach S3-compatible storage only through code tested against a local mock, and hosted mode has no operator console, sign-up or billing (an operator API and plan limits exist).

- **No direct Booking.com / Airbnb / Expedia / MakeMyTrip connection, and the Channex adapter has never been run against Channex.** Those platforms accept only certified partners. You get iCal (delayed, availability only), a documented signed webhook, and an adapter for the aggregator **Channex** (rates, restrictions, availability, booking revisions, a mapping screen, a health card). The adapter was written from Channex's public documentation and tested only against a stand-in server; nobody has connected it to Channex staging or production. Try it on Channex staging first. The hosted plan has one API key for the whole server, not one per hotel.
- **Card payments are a first version, never run against Stripe.** A Stripe payment-link adapter with a signed webhook and refunds exists (unit-tested with stubbed HTTP and a local stand-in server); there is no pre-authorisation, card on file, terminal or other gateway, and card numbers are never handled.
- **Country packs are drafts.** The India pack was assembled from secondary web sources, is marked `draft`, is not applied until the owner acknowledges it, and does not model professional-tax slabs, the old tax regime or the 2025 labour-code wage definition. No other country has a pack. Tax and payroll rules are the hotel's responsibility. See [docs/COMPLIANCE.md](docs/COMPLIANCE.md).
- **No e-invoicing (IRN/QR), no government filing**, no Form C portal submission (the register export gives you the data), no Tally XML (CSV only).
- **No door-lock, PBX, kitchen-display hardware or card-terminal integration.** Printing uses the browser's print dialog (A4 and 80 mm layouts).
- **Groups:** blocks, cut-off release, a tentative > quoted > definite flow, deposit schedules with reminders (through the message queue) and optional release of unassigned rooms, an attrition clause, a printable quote/contract (the legal wording is yours; none is supplied), per-department master-bill routing, a full master bill screen, and rooming lists from CSV or a plain one-sheet `.xlsx` (also as a re-import that edits matched guests). Not built: contract e-signature, room-by-room master/guest splits within one department, rooming lists with several sheets, per-guest payment schedules, group rates that vary by night, automatic attrition posting (a manager posts it).
- **Public booking page languages (English, Spanish, Hindi, German, French) are machine-written drafts** (each non-English page shows a "draft" notice; the hotel's own policy text is shown as the hotel wrote it). The staff app is English only. No right-to-left layout. Display currencies use rates the owner types in; nothing is fetched and charging is always in the hotel currency.
- **Hosted plan is a foundation, not a product:** per-hotel isolated databases and host-based routing exist; sign-up, billing and an operator console do not (an operator API and per-hotel limits do). See [docs/HOSTING.md](docs/HOSTING.md).
- **Not independently security-reviewed** (see [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md)), **not load-tested**, not screen-reader tested, Docker files unverified.
- **Never used in a live hotel.**

Planned work is in [docs/ROADMAP.md](docs/ROADMAP.md), kept separate from what works today.

## Documentation

[Operations](docs/OPERATIONS.md) (install, backups, restore, updates, troubleshooting) · [API](docs/API.md) · [Payroll](docs/PAYROLL.md) · [Compliance](docs/COMPLIANCE.md) · [Distribution](docs/DISTRIBUTION.md) · [Hosting](docs/HOSTING.md) · [Security review](docs/SECURITY-REVIEW.md) · [Market research](docs/research/RESEARCH.md) and [gap analysis](docs/research/GAP-ANALYSIS.md) · [Pilot plan](docs/PILOT.md) · [Roadmap](docs/ROADMAP.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)

## How it is built

Plain Node.js (ESM) with the built-in `node:sqlite` module and **no runtime dependencies**. Money is stored as integer minor units and rates as basis points. One SQLite file in WAL mode holds everything; triggers make folio lines and finalized payslips immutable; versioned migrations upgrade it. The UI is plain JavaScript served by the same process under a strict Content-Security-Policy.

```
src/    db  migrations  stays  pricing  billing  finance  restaurant  guests  ops  payroll  statutory  reports  exports  docs
        channels  messages  public  auth  totp  backup  hosted  api  routes2  server  cli
web/    staff app, public booking and pre-check-in pages, print styles
packs/  country packs (data)        test/  automated tests        e2e/  browser test
```

Run `npm test` (133 tests, no browser needed). Run `npm run test:e2e` to drive every screen in a real browser (needs Playwright).

## Support and contributing

Questions and bugs: [open an issue](https://github.com/Raktim94/stayretto/issues). Security problems: [SECURITY.md](SECURITY.md); do not file a public issue. See [CONTRIBUTING.md](CONTRIBUTING.md). The most useful contribution now is **a real hotel's feedback**: what is missing from your day?

## Licence and commercial options

[AGPL-3.0](LICENSE) © NODEDR INFOTECH PRIVATE LIMITED. You may run, study, modify and share it; if you offer a modified version to others over a network you must publish your source under the same licence. NODEDR INFOTECH PRIVATE LIMITED also intends to offer a hosted plan, support contracts, paid add-ons and reviewed country packs; none is for sale yet.
