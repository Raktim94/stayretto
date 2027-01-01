# Hotel management software: research and design decisions

See also [GAP-ANALYSIS.md](./GAP-ANALYSIS.md) for the full feature gap matrix, compliance notes and market-readiness plan.

Prepared 2026-11-04 for **NodeDR Hotel** (`nodedr-hotel/`). Scope: what hotel owners and staff complain about in current property management systems (PMS), what a "complete" system must cover, and how each finding maps to a design decision.

**How to read the evidence.** Most public material on this topic is vendor marketing or review-site snippets. Nothing below is an independent, audited survey. Each finding is tagged:

- **[reviews]** repeated in user reviews on Capterra / Software Advice / G2 snippets
- **[study]** from the HotelTechReport 2026 PMS study, as relayed by a trade outlet (450 operators)
- **[vendor]** claimed by a software vendor, plausible but self-interested
- **[mine]** my own inference, not sourced

## 1. Problems current owners and staff report

| # | Problem | Evidence | What NodeDR Hotel does about it |
|---|---------|----------|---------------------------------|
| 1 | **Hidden fees**: add-on modules, integration charges, payment-processing cuts, long contracts | [reviews] Cloudbeds reviewers cite add-ons plus payment processing as a large monthly cost for a small hotel; a 2026 buyer's guide lists mandatory add-ons and lock-in as common complaints | Self-hosted, AGPL-3.0, every module included, no per-room or per-user fee. Data is a SQLite file you can copy. |
| 2 | **Slow or unreachable support** (weekends, days to resolve) | [reviews] Hotelogix and Little Hotelier reviewers | You own the server, so the front desk keeps working when a vendor's support queue does not. Public issue tracker; documented backup/restore and troubleshooting. |
| 3 | **System reliability** | [study] 48% of operators say they would switch PMS vendors over reliability problems | Single process, local database, no cloud dependency, so no internet outage stops check-in. Automated tests cover the money paths. |
| 4 | **Slow screens** (20–30 s loads at check-in) | [reviews] one SkyTouch reviewer | Local SQLite: every call is a local query. |
| 5 | **Night audit failures** | [reviews] one Hyatt front-desk employee reports Opera shutting down during audit (large-chain system, anecdotal) | Night audit is one atomic transaction: it posts or it rolls back. It is idempotent (re-running cannot double-post) and refuses to run while restaurant orders are open. |
| 6 | **Double bookings / overbooking** | [vendor] sync lag between channels and PMS; manual re-keying; broken PMS-to-channel links | Availability is checked and the booking written inside one `BEGIN IMMEDIATE` transaction, so two users cannot take the last room. Tested. **Channel-manager sync is not built yet** (see limitations), which is why this is a front-desk and direct-booking guarantee only. |
| 7 | **Weak reporting; manual add-ups** | [reviews] Mews (customisation), protel (surcharge not in reports), RoomKey | Reports derive from the same append-only folio lines as the bills, so totals reconcile by construction: occupancy, ADR, RevPAR, revenue by department, payments by method, outstanding balances, labour cost % of revenue. |
| 8 | **Billing edge cases**: split invoices, corrections | [reviews] protel split-invoice handling called underdeveloped | Multiple folios per reservation; folio lines are immutable (SQLite triggers) and are corrected by a reversal with a mandatory reason; gapless invoice numbers on close. |
| 9 | **Restaurant disconnected from the hotel bill** | [vendor] standalone restaurant POS cannot post to the PMS, so room charges are re-keyed and mis-posted | Restaurant is part of the same database. Room charge verifies room number **and** guest name against the live in-house guest, enforces an optional credit limit, and posts idempotently. |
| 10 | **Time and attendance not connected to payroll** | [vendor] RosterElf, Cognivis, HotelTechReport blog posts; independent complaint data not found | Attendance feeds payroll directly. Overnight shifts attribute to the day they began; overtime computed per day; hourly and monthly staff; per-employee allowances/deductions; finalized runs are locked. |
| 11 | **Staff experience of the PMS affects retention** | [study] Cloudbeds study: 38% of employees say their PMS influenced a decision to leave | Role-based screens: housekeeping sees only rooms, restaurant staff only the restaurant. Short, plain-language workflows. This is a design intent, not yet measured. |
| 12 | **Outages force paper** and leave re-entry work | [vendor] channel-manager status pages | Local-first. The server runs on a machine in the hotel; `GET /api/backup` produces a consistent snapshot. |
| 13 | **Data protection** | [vendor] Hospitality Net piece on PMS data protection | scrypt password hashes, HttpOnly SameSite=Strict sessions, CSRF header on writes, strict CSP, audit log of every sensitive action. **No card numbers are stored** (see limitations). |
| 14 | **Tax rules that change** | [vendor/blogs] India's 22 Sep 2025 GST change (rooms up to ₹7,500/day at 5% without ITC, above that 18% with ITC); sources **disagree** on how hotel restaurants are classified (daily tariff vs "specified premises" status from prior-year value) | Tax is configuration, not code: rules by department and per-unit price range, editable at any time. **The product ships no country's tax rates as truth.** Demo data uses placeholder rates. Have your accountant confirm rates; the restaurant rule in particular must be checked against the primary notification. |

## 2. What "complete" means: scope map

Coverage reflects the code in this repository, not the roadmap.

| Area | Included in v0.1 | Not included (roadmap / limitation) |
|------|------------------|-------------------------------------|
| Reservations | Room types, availability by night, create/cancel, rate lock, advance payment, cancellation fee and refund flow, check-in/out with room assignment | Group blocks, rate plans/seasons, waitlist, online booking engine |
| Front desk | Folios, split folios, charges, payments, reversals, invoices, night audit, business date | Door-lock integration, e-invoicing/government portals, printed invoice templates (data is available via API) |
| Housekeeping | Clean/dirty/inspected, out-of-order with dates and reason, check-in blocked on dirty room | Task assignment and mobile checklists, lost & found, maintenance tickets |
| Restaurant | Tables, menu, orders, kitchen ticket, void with reason, cash/card/UPI/room-charge billing | Recipes/stock, KDS screen, table merge/split, modifiers, happy-hour pricing |
| Staff & payroll | Employees, attendance, overtime, leave, allowances/deductions, draft → finalized runs | Shift roster, statutory filings, bank payment files, payslip PDFs |
| Reports | Occupancy, ADR, RevPAR, revenue by dept, payments by method, outstanding folios, F&B, labour %| Forecasting, pickup/pace, exports to accounting packages |
| Platform | Roles, audit log, backups, REST API | Multi-property, OTA/channel manager, online payments, email/SMS, offline sync between machines |

## 3. Design principles derived from the research

1. **Money is integer minor units; rates are basis points.** No floating-point drift.
2. **Append-only ledger.** Folio lines cannot be updated or deleted at the database level.
3. **One transaction per business action.** Booking, check-out, night audit and payroll finalize either fully happen or fully roll back.
4. **Idempotent postings.** Unique references stop duplicate room and restaurant charges.
5. **Configuration over hard-coded compliance.** Taxes, overtime thresholds, allowances and deductions belong to the hotel.
6. **Say what it does not do.** The README lists limitations next to features.

## 4. Open questions to validate with real hotels

- Which OTA channels matter first (Booking.com, Airbnb, Expedia, MakeMyTrip, Agoda)? Each needs its own certification or a channel-manager partner.
- Is a payment gateway needed in the PMS, or do hotels settle on separate card terminals? (v0.1 records payments and never touches card data.)
- Country-specific invoice formats and payroll statutory rules for the first target market.
- Whether an offline-capable second front-desk terminal is needed, or one server on the LAN is enough.

## 5. Additional findings (second research pass)

| Finding | Evidence | Consequence for NodeDR Hotel |
|---------|----------|------------------------------|
| Buyer's guides agree the core is reservations, rate management, channel/booking-engine sync, open APIs and reporting; they **disagree** on housekeeping tools and guest profiles for small hotels | [vendor] [RateGain](https://rategain.com/blog/property-management-system-features-2026-guide/), [Hotelogix](https://www.hotelogix.com/blog/hotel-pms-checklist), [ELO PMS](https://www.elopms.com/blog/hotel-pms-features-checklist) | Reservations, reporting and a documented REST API are done. **Rate management, channel sync and a booking engine are the main gaps** and lead the roadmap. |
| Integration is a top pain point (one vendor survey says 38%); closed or costly APIs lock hotels in; vendors reportedly charge heavily per connection; switching systems loses data | [vendor] [Hospitality Net](https://www.hospitalitynet.org/opinion/4133512/hospitality-technology-pain-points-why-hoteliers-are-switching-systems), [Hospitality Net](https://www.hospitalitynet.org/opinion/4132902/the-problem-with-pmss-how-to-approach-choosing-new-hotel-tech) | Full REST API with no per-connection fee; data is a plain SQLite file. **Not yet built: bulk CSV export and import tooling**, which belong on the roadmap because lock-in is the other side of migration pain. |
| Open-source alternative exists: QloApps (PMS, booking engine, channel manager) is free to self-host under OSL-3.0, but many features are paid add-ons (listed examples: housekeeping, occupancy-based pricing) and advanced reporting is described as limited | [reviews/listings] [FitGap](https://us.fitgap.com/products/050909/qloapps), [GetApp](https://www.getapp.com/hospitality-travel-software/a/qloapps) | Do not claim "the only open-source option". Differentiators we can honestly claim: every module included under MIT, restaurant POS and payroll in the same ledger. QloApps is ahead on booking engine and channel manager. |
| **India: foreign-guest registration.** Hotels must report each foreign guest on Form C within 24 hours of arrival (Foreigners Act 1946, Registration of Foreigners Rules 1992), via the Bureau of Immigration portal; separate Indian/foreign guest registers are expected; police enforcement reported (Gurugram, Jan 2026). Timing and state practice vary; some sources conflict | [official/news] [India.gov.in](https://www.india.gov.in/online-form-c-bureau-immigration), [ImmiHelp](https://www.immihelp.com/nri/foreigner-registration/hotel-keepers-report.html) | **Not built.** NodeDR Hotel stores guest ID type/number but has no nationality field, guest register report or Form C export. Added to roadmap and limitations. Check the portal's current technical requirements before building; no source found on API integration. |

**Still unknown:** independent data on how often small hotels double-book, real prices for most PMS products, and whether small independent hotels prefer cloud over self-hosted (one source calls cloud the de facto standard, which is a real adoption risk for a self-hosted product).

## Sources

- [HotelTechReport 2026 PMS impact study, as summarised by 10 Minutes News for Hoteliers](https://en.10minhotel.com/2025/12/11/hotels-save-500-hours-annually-with-modern-pms-platforms-according-to-the-hoteltechreport-2026-pms-impact-study)
- [Cloudbeds study on hotel tech and employee retention](https://en.10minhotel.com/2025/01/15/poor-hotel-tech-is-affecting-employee-retention-cloudbeds-finds)
- [Cloudbeds reviews, Capterra](https://www.capterra.com/p/158839/Cloudbeds/reviews)
- [Hotelogix reviews, Capterra](https://capterra.com/p/76374/Hotelogix/reviews/?page=2)
- [Mews reviews, Capterra](https://www.capterra.com/p/145487/Mews-Commander/reviews)
- [protel PMS reviews, Capterra](https://www.capterra.com/p/83669/protel-PMS/reviews/)
- [RoomKeyPMS reviews, Capterra](https://capterra.com/p/5937/RoomKeyPMS/reviews/)
- [Best Hotel PMS in 2026 buyer's guide (pricing complaints)](https://geekchamp.com/?p=248442)
- [Hyatt front desk employee review (night audit)](https://www.glassdoor.com.hk/Reviews/Employee-Review-Hyatt-E2839-RVW97981173.htm)
- [Channex: double bookings even with a channel manager](https://medium.com/channex/3-annoying-ways-to-get-double-bookings-even-if-you-use-a-channel-manager-or-crs-cd88c51895fd)
- [RateGain: the real cost of double bookings](https://uno.rategain.com/blog/reduce-double-bookings/)
- [Hospitality Net: PMS data protection](https://www.hospitalitynet.org/opinion/4133950/5-things-every-hotelier-should-know-about-pms-data-protection)
- [apaleo: POS non-reservation charge postings](https://apaleo.dev/guides/business-cases/pos-integration/non-reservation-postings)
- [Odoo hotel room charge module (audit-log requirements)](https://apps.odoo.com/apps/modules/19.0/hotel_room_charge)
- [RosterElf: payroll integration for hotels](https://www.rosterelf.com/blog/payroll-integration-hotels)
- [HotelTechReport: time and attendance integration](https://hoteltechreport.com/news/when-time-doesnt-add-up-why-hospitality-companies-cant-afford-poor-time-and-attendance-integration)
- [AxisRooms: hotel GST 2025](https://blog.axisrooms.com/hotel-gst/)
- [Taxguru: GST on hotel restaurants where room tariff is 5%](https://taxguru.in/?p=990663)
- [DisyTax: GST for hotel restaurants 2026](https://disytax.com/gst-for-hotel-restaurant/)
- [Open-source alternatives landscape: QloApps and others (fitgap)](https://us.fitgap.com/search/hotel-software/open-source)
- [QloApps on FitGap](https://us.fitgap.com/products/050909/qloapps)
- [QloApps on GetApp](https://www.getapp.com/hospitality-travel-software/a/qloapps)
- [RateGain: PMS features 2026](https://rategain.com/blog/property-management-system-features-2026-guide/)
- [Hotelogix: PMS checklist](https://www.hotelogix.com/blog/hotel-pms-checklist)
- [ELO PMS: feature checklist](https://www.elopms.com/blog/hotel-pms-features-checklist)
- [Hospitality Net: why hoteliers are switching systems](https://www.hospitalitynet.org/opinion/4133512/hospitality-technology-pain-points-why-hoteliers-are-switching-systems)
- [Hospitality Net: the problem with PMSs](https://www.hospitalitynet.org/opinion/4132902/the-problem-with-pmss-how-to-approach-choosing-new-hotel-tech)
- [India.gov.in: online Form C](https://www.india.gov.in/online-form-c-bureau-immigration)
- [ImmiHelp: hotel keeper's report for foreigner registration](https://www.immihelp.com/nri/foreigner-registration/hotel-keepers-report.html)
