# NodeDR Hotel: market-readiness gap analysis

Prepared 2026-11-04. Companion to `RESEARCH.md` (problems with current software). This document answers: **what does a hotel need, what does NodeDR Hotel v0.1 have, and what must be added before a hotel can safely run on it?**

## 0. How this was researched, and its limits

- About 30 web searches across: PMS feature checklists, channel connectivity, payments/PCI, India tax (GST, e-invoicing), India payroll and labour law, India foreign-guest registration, data protection, competitor pricing, housekeeping/maintenance, F&B, rate management, city ledger, door locks, accounting integration, hosting model, open-source business models.
- **Not done, and it matters:**
  - **No primary sources were read.** Direct page fetches failed in this session (`developers.booking.com`, `channex.io` did not resolve). Every statutory figure below comes from consultant/vendor blogs and must be confirmed against the official notification before it is built or shown to users. Fix: allow those domains in the session's network settings, then re-verify.
  - **No competitor was trialled, no hotel owner or front-desk staff member was interviewed, no real quotes were obtained.** Prices are indicative and often contradict each other.
  - Target market is **assumed** to start with India (the owner is in India and GST was discussed); this needs confirming (section 9).
- Evidence tags: **[official]** government/standards body, **[vendor]** vendor docs/blog, **[review]** user reviews, **[blog]** consultant/trade blog, **[inference]** my reasoning.

## 1. Verdict on market-readiness

NodeDR Hotel v0.1 covers the core ledger well (bookings, folios, night audit, restaurant room charge, payroll arithmetic, reports). It lacks most of what a hotel needs to **operate a normal day**, and everything needed to **stay legal in India**. The gaps fall into five groups:

1. **Day-to-day front-desk actions** missing (modify booking, room move, extend stay, no-show, guest profiles).
2. **Printed/legal output** missing (tax invoice, credit note, registration card, payslips, Form C data).
3. **Distribution** missing (channel manager, booking engine, online payments).
4. **Operations tooling** thin (housekeeping tasks, maintenance, cashier shift close, kitchen/printer integration, stock).
5. **Deployment and administration** unsuitable for non-technical owners (needs Node.js, no installer, no user-management screen, no password reset, no upgrade path).

Section 7 proposes what "market-ready v1" should mean.

## 2. Feature gap matrix

Status: **Done** = built and tested; **Partial** = something exists; **Missing**. Priority: **P0** = a hotel cannot run or stay legal without it; **P1** = expected within the first months; **P2** = later. Effort: S (days), M (1–3 weeks), L (a month or more) for one developer; rough inference, not sourced.

### A. Reservations and front desk

| Need | Status | Pri | Effort | Notes / evidence |
|------|--------|-----|--------|------------------|
| Create / cancel booking, availability, rate lock | Done | | | |
| **Modify reservation** (dates, room type, rate, guests) | Missing | P0 | M | Basic daily operation [inference]; vendor SOP lists did not give procedures, so design with a real front desk |
| **Room move** (with rate/ housekeeping side effects) | Missing | P0 | S | [inference]; Oracle's lock API lists "room move" as a standard key event [vendor] |
| **Extend stay / early departure fee** | Partial (early checkout works) | P0 | S | |
| **No-show** processing (fee, release inventory) | Partial (reported only) | P0 | S | night audit lists them but nothing acts |
| **Guest profiles**: search, history, notes, repeat-guest recognition | Missing (table exists, no UI) | P0 | M | buyer guides split on CRM for small hotels [blog]; minimum is search and history |
| Walk-in fast path (book + check in in one step) | Partial | P1 | S | |
| Early check-in / late check-out charges | Missing | P1 | S | |
| Group bookings, blocks, rooming list, cut-off | Missing | P1 | L | search found no concrete cut-off practice; needs hotel input |
| **Rate plans**: seasons, weekday/weekend, length-of-stay, closed-to-arrival/departure, derived rates, corporate rates | Missing | P0 for seasonal hotels, else P1 | L | restrictions (CTA/CTD, MinLOS, stop-sell) are standard in channel managers [vendor: SiteMinder, Cloudbeds, Apaleo docs] and are what an OTA sync must publish |
| Deposit policy / auto-cancel / payment schedule | Missing | P1 | M | |
| Booking source and commission tracking | Partial (source field) | P1 | S | |
| Waitlist, day-use, intentional overbooking | Missing | P2 | M | |

### B. Billing, tax and finance

| Need | Status | Pri | Effort | Notes / evidence |
|------|--------|-----|--------|------------------|
| Folios, payments, refunds, reversals, gapless invoice no. | Done | | | |
| **Printable / PDF tax invoice** with hotel GSTIN, guest name/address, guest GSTIN for business stays, SAC, taxable value, rate, CGST/SGST or IGST, place of supply | Missing | P0 (India) | M | fields cited from Rule 46 CGST Rules [blog]; SAC 996311 for room accommodation [blog] |
| **Tax model for GST**: CGST/SGST/IGST split, per-night slab (≤₹7,500 → 5% no ITC; above → 18% with ITC from 22 Sep 2025) | Partial (slabs exist, no split/place of supply) | P0 (India) | M | **restaurant-in-hotel rule is contested between sources** (daily tariff vs "specified premises") [blog]; confirm with CA and the notification |
| **E-invoicing (IRN/QR)** | Missing | P1 → P0 above ₹5 crore turnover | L | ₹5 crore threshold from 1 Aug 2023; 30-day reporting limit applies at ₹10 crore from 1 Apr 2025 [blog]; confirm with GSTN advisories |
| **Credit notes** (a closed, invoiced folio cannot be edited today; corrections after invoicing need a credit note) | Missing | P0 | M | [inference] |
| **Cashier shifts**: drawer open/close, per-cashier totals, shift handover report | Missing | P0 | M | front-desk SOPs list cash/card reconciliation at shift close [blog] |
| **City ledger / direct billing**, corporate accounts, A/R aging, statements | Missing | P1 | L | standard in PMS products; guest sign-off at checkout and aging thresholds are common controls [vendor: RoomKey, Infor, eZee docs] |
| Move charges between folios / rooms | Partial | P1 | S | |
| Discounts, comps and approval limits | Missing | P1 | M | |
| Optional service charge and tips | Missing | P1 (India) | S | CCPA 2022 guidelines bar default service charge; Delhi HC reportedly upheld them in Mar 2025 [blog, unverified]. Must be optional and clearly shown |
| Accounting export (Tally XML / CSV, GSTR-1-ready data) | Missing | P1 | M | Hotelogix and Aiosell advertise Tally connectors [vendor]; no source confirms GSTR-1-format export from any PMS |
| Multi-currency | Missing | P2 | M | |
| Night-audit reports: trial balance, daily revenue, manager's flash | Partial (summary + reports) | P1 | M | search did not cover USALI report formats |

### C. Distribution and payments

| Need | Status | Pri | Effort | Notes / evidence |
|------|--------|-----|--------|------------------|
| **Two-way channel manager** (Booking.com, Airbnb, Expedia, MakeMyTrip, Goibibo) | Missing | P0 for OTA-dependent hotels | L | See section 3 |
| iCal calendar sync (interim) | Missing | P1 | S–M | blocks dates only, no rates; delays of 30 minutes to hours, so double bookings remain possible [blog] |
| **Booking engine / website widget** | Missing | P1 | L | OTA commissions are commonly quoted at 15–25% [vendor]; engine must read the same inventory transactionally |
| **Online payments** (gateway, deposits, refunds) | Missing | P1 | L | see PCI note, section 4 |
| Card terminal / UPI reconciliation | Missing | P1 | M | |

### D. Housekeeping and maintenance

| Need | Status | Pri | Effort | Notes |
|------|--------|-----|--------|-------|
| Room states, out-of-order | Done | | | |
| Daily assignment sheets per attendant, do-not-disturb, inspection step, productivity | Missing | P1 | M | [vendor] Newhotel, Protel, Unifocus |
| Phone-friendly housekeeping UI (offline-tolerant) | Missing | P1 | M | one vendor stresses offline use for weak Wi-Fi [vendor] |
| Maintenance work orders with photos, room-blocking | Missing | P1 | M | [vendor] Protel, Softinn |
| Lost and found linked to reservation | Missing | P2 | S | [vendor] Unifocus |
| Linen and minibar inventory | Missing | P2 | M | |

### E. Restaurant and F&B

| Need | Status | Pri | Effort | Notes |
|------|--------|-----|--------|-------|
| Orders, kitchen ticket, voids, room charge with verification | Done | | | |
| **Thermal receipt and KOT printing** | Missing | P0 | M | every restaurant POS in the results assumes it [vendor] |
| Modifiers, per-station kitchen routing, kitchen display | Partial (free-text note) | P1 | M | [vendor] Petpooja, eResto |
| Split bill, merge/transfer table, discounts | Missing | P1 | M | [vendor] |
| Menu stock, recipes and costing, purchases | Missing | P1–P2 | L | search found no authoritative source on recipe-based deduction |
| Room service, bar, banquets/events | Missing | P2 | L | |
| Statutory notices on bill (FSSAI licence no.) | Unknown | P1 | S | verify; one source says FSSAI registration is required for every food business [blog] |

### F. Staff and payroll

| Need | Status | Pri | Effort | Notes |
|------|--------|-----|--------|-------|
| Attendance, overtime, leave (paid/unpaid), components, locked runs | Done | | | |
| **Payslip PDF and bank transfer file** | Missing | P0 if payroll is sold | M | |
| **India statutory deductions**: PF, ESI, professional tax (state-wise), TDS on salary | Missing (config only) | P0 if payroll is sold in India | L | Sources disagree on PF wage ceiling (₹15,000 vs a reported rise to ₹25,000 from 17 Sep 2026); ESI 3.25% employer + 0.75% employee, ₹21,000 ceiling; PT varies by state; minimum wages are state/schedule-specific [blog] |
| **New labour codes** (in force 21 Nov 2025: standard wage definition etc.) | Unknown | P0 if payroll is sold | M | details not verified; Khaitan note on hotels exists [blog] |
| Roster / shift planning, leave balances and approvals | Missing | P1 | L | |
| Biometric / device attendance import | Missing | P2 | M | |
| Advances, bonus, gratuity, final settlement | Missing | P2 | L | |

Honest option: **do not market payroll as statutory-compliant**; sell it as attendance-to-gross-pay with configurable deductions until a local accountant has certified a country pack.

### G. Guest experience and communication

| Need | Status | Pri | Effort | Notes |
|------|--------|-----|--------|-------|
| **Booking confirmation by email / WhatsApp / SMS** | Missing | P0 | M | WhatsApp needs pre-approved templates and a Business Solution Provider; template approval ~24–48 h [vendor] |
| Pre-arrival message with online check-in and ID upload | Missing | P1 | M | [vendor] |
| **Digital registration card** (ID type/number, signature) | Missing | P0 | M | ties to Form C |
| Post-stay review request | Missing | P2 | S | |

### H. Reporting

| Need | Status | Pri | Effort | Notes |
|------|--------|-----|--------|-------|
| Occupancy, ADR, RevPAR, revenue, payments, labour % | Done | | | |
| TRevPAR, GOPPAR (needs cost data), pickup/pace, source/segment reports | Missing | P1 | M | RevPAR counts room revenue only; TRevPAR adds other revenue; GOPPAR adds cost [blog] |
| CSV/Excel export of every report | Missing | P0 | S | owners expect to take data away; lock-in is a recurring complaint [blog] |
| Forecast and budget vs actual | Missing | P2 | L | |

### I. Platform, security and administration

| Need | Status | Pri | Effort | Notes |
|------|--------|-----|--------|-------|
| Roles, audit log, throttling, backup download | Done | | | |
| **User management screen, password change/reset, optional 2FA** | Missing | P0 | M | |
| **Non-technical installer** (Windows/Linux package, auto-start, HTTPS) | Missing | P0 | L | Node.js requirement excludes most owners |
| **Scheduled automatic off-site backup + restore tool + test** | Missing | P0 | M | self-hosted hotels without IT staff are the most exposed to missed backups and patching [vendor]; ransomware downtime claim of 21 days is a vendor figure |
| Schema migrations and safe upgrades | Missing | P0 | M | |
| Audit-log viewer UI, data retention and erasure tools | Missing | P1 | M | DPDP: see section 4 |
| Bulk import/export (guests, rooms, rates, history) and migration from other PMSs | Missing | P1 | L | failed migrations are a documented pain [vendor case studies] |
| Mobile/tablet-optimised UI, PWA, offline tolerance | Missing | P1 | M | |
| Multi-language, localisation (dates, currency, tax) | Missing | P1 | M | |
| Multi-property | Missing | P2 | L | |
| Public, versioned API with webhooks and OpenAPI spec | Partial (REST, no spec) | P1 | M | "open API" is a non-negotiable buyer criterion [blog] |
| Automated UI tests, load tests, security review, accessibility audit | Missing | P0 before any hotel uses it | M | |

### J. Hardware and integrations

| Need | Status | Pri | Notes |
|------|--------|-----|-------|
| Door locks / key cards | Missing | P2 | one vendor blog puts lock hardware at $100–$500/door, installed $800–$3,500/door, and PMS integration at $5,000–$20,000 [blog, single source]; aggregator APIs (Seam via HotelFriend) may avoid per-brand work [vendor] |
| Thermal printers, cash drawer, barcode/QR | Missing | P0 for restaurant | |
| Payment terminals | Missing | P1 | |
| CCTV, telephony/PBX, in-room TV | Missing | P2 | |

### K. Compliance (India) in one place

| Obligation | What the sources say | Product impact |
|------------|----------------------|----------------|
| **Form C** for each foreign guest | Hotels, guest houses etc. must report foreigners to registration authorities within 24 h of arrival via the Bureau of Immigration online portal; one form per individual; Foreigners Act 1946 and Registration of Foreigners Rules 1992; arrests of hotel managers reported in Gurugram, Jan 2026; practice varies by state; some sources conflict on timing [official portal listing + news] | Needs nationality, passport/visa data, arrival/departure, a Form C export or portal helper. No source found on a public API; check portal terms |
| Separate guest registers (Indian / foreign) | referenced as Form B (formerly F) [secondary source] | Register report |
| **GST** | see B. Invoice fields, SAC, slab, e-invoicing thresholds | Tax engine and invoice |
| **DPDP Act / Rules 2025** | notified 13 Nov 2025; most data-fiduciary duties apply from 13 May 2027; breach: inform the Board without delay, detailed report within 72 h, notify each affected person; erasure notice 48 h before deletion; logs kept at least 1 year [blog] | Guest ID copies and contact data are personal data: need notice/consent text, retention and erasure tooling, breach runbook |
| **Labour and payroll** | see F | |
| **Service charge** | see B | |
| **FSSAI** for the restaurant | registration/licence required for food businesses [blog] | licence number on bills |
| **PCI DSS** | see section 4 | never store card data; use hosted payment pages |

Other countries will have their own equivalents; none were researched.

## 3. Channel connectivity: realistic routes

| Route | What the sources say | Verdict |
|-------|----------------------|---------|
| **Certify directly with Booking.com** | Official docs require HTTPS/TLS 1.2, OTA 2003B and B.XML schemas, support for all API functions, loading at least a year of rates and availability. A vendor claims onboarding is periodically closed and a from-scratch certified integration takes 12–18 months; another 2026 guide says the portal is not accepting registrations. **Unverified.** | Not a realistic first step for a new product |
| **Airbnb software partner** | Partner tiers exist (Preferred+ examples: Hostfully, Hostaway, Rentals United); requirements not found | Same |
| **White-label channel manager API** (Channex) | Flat platform fee from **$130/month** plus about **$7 per hotel** and $0.50 per vacation-rental unit per month (per-property rate falls with volume), unlimited users, mapping API, onboarding help; claims 78+ OTAs including Booking.com, Airbnb, Expedia, MakeMyTrip. You still test, certify with the provider and get each OTA account authorised. Other APIs found: ChannelRush (no per-channel certification fee claimed), Rentals United (90+ channels), WebBookingPro (reseller; €100/month minimum) [vendor, pricing unverified] | **Most plausible route.** Cost is per hotel, so it must be passed on or bundled in a hosted plan; self-hosted users would need their own provider account |
| **iCal sync** | availability only, no rates; 30 min to several hours delay; per-property set-up [blog] | Stop-gap with a clear warning |
| **Direct booking engine** | removes commission for direct sales only; needs the same inventory | Complements, does not replace, a channel manager |
| **Partner with an existing Indian channel manager** (AxisRooms etc.) | AxisRooms publishes an India channel-manager guide; no API/partner terms found | Needs a follow-up conversation, not search |

## 4. Payments and PCI

- Keeping the PMS out of card data is the standard route: hosted payment page or tokenisation, so the hotel typically falls under the lightest SAQ (SAQ A) rather than SAQ D [vendor]. Scope is reduced, not removed: vendor attestations of compliance, staff procedures, and control of scripts on payment pages still apply, and PCI DSS 4.0.1 added payment-page script monitoring [vendor]. The acquirer decides the questionnaire type. **Check the official SAQ A criteria.**
- India: Razorpay, Stripe and PayU appear in hotel-site offerings, with UPI support [vendor]. Which gateway to support first is an open question.
- Recommendation: v1 records payments; v1.x adds one gateway via hosted checkout and webhooks. Never accept card numbers into NodeDR Hotel.

## 5. Competitive landscape (indicative, prices unverified and contradictory)

| Product | Indicative price | Notes |
|---------|------------------|-------|
| Cloudbeds | from about $15/room/month; another source says $150–$500/month minimum | review complaints: add-ons plus payment processing [review] |
| Mews | about $15–30/room/month or quote | reporting/customisation limits [review] |
| Little Hotelier | about $39/month +1% booking fee, or about $109/month | small properties |
| eZee Absolute | from about $49/month; India blog: ₹2,000–₹4,500/month | mature, India-focused; small hotels may need help with customisation [blog] |
| Hotelogix | $3.99/room/month in one source; ₹3,000–₹8,000/month in others | slow weekend support in reviews [review] |
| Djubo | not found | certified MakeMyTrip Connect integration claimed [blog] |
| QloApps (open source) | core free (OSL-3.0); paid add-ons (listed examples: housekeeping $149, occupancy pricing $99); reviews sparse | direct open-source competitor; includes booking engine and channel manager; advanced reporting described as limited [listing] |
| Odoo hotel modules, others | not researched | |

Takeaways:
- Hosted Indian competitors cost roughly ₹2,000–₹8,000/month. A self-hosted free product **competes on ownership and an included restaurant and payroll, not on price alone**.
- Satisfaction data: one study says 55.2% of hoteliers are not satisfied with their PMS vendor; hoteliers keep a PMS 5–20 years; 31% cite integration as a barrier [vendor-cited]. Switching is hard, so **import tools and a parallel-run mode matter more than features**.

## 6. Positioning risks

1. **Cloud is the default expectation.** Sources call cloud PMS the de facto standard for small and mid-size hotels and argue self-hosted small hotels miss backups and patches [vendor]. A product needing Node.js on a hotel PC will be rejected by most owners unless installation and backups are automated, or a hosted option exists.
2. **Open source alone is not a reason to buy.** QloApps already exists. The differentiators we can defend (all modules included, one ledger across rooms, restaurant and payroll, tested billing) must be proven in a real hotel.
3. **Compliance is a liability.** Shipping tax, Form C or payroll features that are slightly wrong is worse than not shipping them. Use accountant-reviewed country packs.
4. **Channel dependence.** Without a channel manager the product cannot serve hotels that rely on OTAs, which is most of them.

## 7. Proposed definition of "market-ready v1" (for a first paying hotel)

A hotel with 10–40 rooms and a restaurant, in India, that sells partly through OTAs.

**Must have (P0 above):**
1. Modify booking, room move, extend stay, no-show, guest profiles/search.
2. Tax invoice PDF with GST fields, credit notes, cashier shift close, CSV export of reports.
3. Registration card and Form C data export (after reading the portal's current requirements).
4. Channel manager through a white-label provider, plus rate plans with restrictions, so inventory is not hand-synced.
5. Booking confirmation by email and WhatsApp/SMS.
6. Receipt/KOT printing.
7. User management, password reset, scheduled off-site backups, safe upgrades, non-technical installer (or a hosted offering).
8. Accountant review of the GST model; payroll sold only as "gross-to-net with configurable deductions" unless statutory logic is certified.
9. UI automated tests, security review, accessibility pass, and a **pilot in one real hotel running in parallel with its existing system for a full month**.

**Next (P1):** booking engine and payments, city ledger, housekeeping tasks and maintenance, Tally export, rate/KPI reports, modifiers and stock, WhatsApp pre-arrival.

**Later (P2):** door locks, multi-property, banquets, advanced payroll.

Rough size: P0 is several months of focused work for one developer, mostly because of channel integration, compliance output and installers. This is an inference, not a researched number.

## 8. What to verify against primary sources (blocked by network in this session)

- Booking.com Connectivity docs and current onboarding status; Airbnb software-partner requirements; Channex pricing page.
- CBIC notification text: hotel room slabs and hotel-restaurant classification; e-invoicing notification and thresholds; Rule 46 invoice fields.
- Bureau of Immigration Form C portal: data fields, filing channel, any API.
- EPFO wage-ceiling notification (₹15,000 vs ₹25,000); ESIC rates; state professional-tax schedules; labour-code rules published by the Ministry of Labour.
- MeitY DPDP Rules 2025 text; CCPA service-charge order and the Delhi High Court judgment.
- PCI SSC SAQ A eligibility document.
- Real competitor quotes in INR for a 20-room hotel.

## 9. Decisions (made by the owner, 2026-11-04)

| Question | Decision |
|----------|----------|
| Market | **Global**, India first because its rules were researched first |
| Delivery | **Both**: self-hosted and a hosted plan (the hosted plan carries more features and marketing) |
| Licence | **AGPL-3.0** |
| Business model | **All four**: support contracts, hosted service, paid add-ons, reviewed country packs |
| Payroll | **Full statutory**, delivered as reviewable country packs |
| Pilot hotel | **Not yet answered**; see `nodedr-hotel/docs/PILOT.md` |

## 9a. Status after the 0.2 build

Reading guide: **Done** = built and covered by tests or the browser test; **Partial** = built with a stated limit; **Not done** = still open. "Done" never means "proven in a live hotel": nothing has been.

| Gap (section 2) | Status |
|-----------------|--------|
| Modify booking, room move, extend stay, no-show, walk-in | Done |
| Guest profiles, search, history, consent, data export and erasure | Done |
| Rate plans, seasons, restrictions | Done (no group blocks, packages or derived corporate rate tables beyond plans) |
| Tax invoice PDF with tax ID, SAC/HSN, place of supply, tax components | Done as printable HTML (save as PDF from the browser) |
| Credit notes | Done |
| Cashier shifts and close report | Done |
| City ledger, ageing, statements, commissions | Done |
| Discounts with approval; optional service charge | Done |
| Accounting export | Partial: CSV only; no Tally XML |
| E-invoicing (IRN/QR), return filing | **Not done** |
| Channel manager | Partial: iCal and a documented signed webhook link; **no provider bridge, no certified OTA connection** |
| Booking engine | Partial: basic public page, no online payment |
| Online payments | Partial: signed webhook only; no gateway integration |
| Booking confirmation, pre-arrival, thank-you messages | Done as stored messages with click-to-send links or a provider webhook; no bundled WhatsApp/SMS/email sender |
| Digital registration card, ID fields, signature, consent | Done |
| Form C data export | Partial: register CSV; **no portal submission** |
| Housekeeping tasks, maintenance work orders, lost and found | Done (desktop UI; no phone-first or offline mode) |
| Receipt and KOT printing | Done via browser print layouts; no direct thermal-printer driver |
| Modifiers, stations, split bill, table move | Done |
| Stock, recipes, cost of goods | Done |
| Payslip print, bank file | Done |
| India statutory deductions | Partial: draft pack (PF, ESI, TDS); **PT slabs, old regime and labour-code wages missing**; unreviewed |
| Other countries' statutory rules | **Not done** (engine and template only) |
| Roster | Done (basic) |
| User management, password reset, 2FA | Done |
| Scheduled verified backups, restore, migrations | Done; off-site copy is the operator's job |
| Non-technical installer | **Not done** (Docker, systemd unit unverified) |
| Hosted plan | Partial: data isolation and routing; **no sign-up, billing or operations** |
| CSV export of reports | Done |
| TRevPAR, GOPPAR, pickup, source, flash reports | Done |
| Multi-language | **Not done** |
| Door locks, telephony | **Not done** |
| UI automated tests, security review, accessibility pass | Partial: browser test of every screen; own security review; **no independent audit, load test or screen-reader test** |
| Pilot in a real hotel | **Not done** |

## 10. Sources (search results; secondary unless marked)

- Channel connectivity: [Booking.com connectivity APIs](https://developers.booking.com/connectivity/docs) (official, not fetched), [Rentals United on Booking.com API](https://rentalsunited.com/blog/how-the-api-for-booking-com-works/), [Channex pricing](https://channex.io/pricing), [Channex integrations](https://channex.io/integrations), [ChannelRush API](https://www.channelrush.com/channel-manager/api), [WebBookingPro](https://webbookingpro.com/channel-manager-api-for-pms/), [Airbnb software partners](https://www.airbnb.com/software-partners), [iCal limitations (Rental Ninja)](https://try.rental-ninja.com/blog/how-to-sync-your-airbnb-and-booking-com-calendars-without-a-channel-manager-using-ical-avoiding-overbookings), [AxisRooms: channel managers in India](https://blog.axisrooms.com/best-channel-manager-software-in-india/)
- Payments/PCI: [StayNTouch on PCI scope](https://www.stayntouch.com/articles/?p=278), [Adyen: PCI and tokenization for hotels](https://www.adyen.com/en_AE/knowledge-hub/pci-compliance-and-tokenization-for-hotels), [Roommaster: hotel PCI guide](https://www.roommaster.com/blog/hotel-pci-compliance-guide)
- India tax: [Exceed HMS: GST billing for hotels](https://www.exceedhms.com/gst-billing-for-hotels-india-guide.php), [TaxGarden: hotel GST invoice guide](https://taxgarden.in/blog/hotel-gst-invoice-generation-billing-complete-guide-for-hotels-2026), [Busy: GST hotel room](https://busy.in/gst-rates/hotel-room/), [Fiscal Requirements: 30-day e-invoice limit](https://www.fiscal-requirements.com/news/3480-e-invoicing-30-day-reporting-in-india-threshold-cut-april-2025), [Taxscan: 30-day e-invoice rule](https://www.taxscan.in/new-30-day-e-invoice-rule-from-april-1-2025-what-businesses-need-to-know/502806), [Taxguru](https://taxguru.in/?p=958031)
- India payroll and labour: [Commenda](https://www.commenda.io/india/statutory-compliance), [Wisemonk](https://www.wisemonk.io/blogs/payroll-compliance-in-india), [Khaitan & Co: labour reforms and hotels](https://www.khaitanco.com/sites/default/files/2026-03/Indian%20Labour%20Law%20Reforms%20and%20What%20They%20Really%20Mean%20for%20Hotels.pdf), [EY: labour codes](https://www.ey.com/content/dam/ey-unified-site/ey-com/en-in/alerts-hub/2025/11/new-labour-codes-implemented-across-the-country-effective-21-november-2025.pdf)
- Service charge: [SS Rana](https://ssrana.in/articles/hotels-and-restaurants-barred-from-levying-service-charge/), [Moneylife](https://moneylife.in/article/hotel-service-charge-is-illegal-ccpa-fines-restaurants-orders-refunds/79635.html), [RMLNLU Law Review](https://rmlnlulawreview.com/2022/10/10/ccpa-service-charge-guidelines/)
- Foreign-guest registration: [India.gov.in online Form C](https://www.india.gov.in/online-form-c-bureau-immigration), [ImmiHelp: hotel keeper's report](https://www.immihelp.com/nri/foreigner-registration/hotel-keepers-report.html), [Mondaq: landlords must report foreigners](https://www.mondaq.com/india/general-immigration/477226/landlords-in-india-must-report-the-stay-of-foreign-nationals-on-their-premises), [Fragomen](https://www.fragomen.com/news/residence-reporting-form-likely-become-mandatory)
- Data protection: [EY: DPDP Rules 2025](https://www.ey.com/en_in/insights/cybersecurity/transforming-data-privacy-digital-personal-data-protection-rules-2025), [Legal500: DPDP breach notification](https://www.legal500.com/intelligence/india/privacy/dpdp-data-breach-notification-in-india-timelines-requirements-and-key-compliance-considerations), [India Briefing](https://www.india-briefing.com/news/dpdp-rules-2025-india-data-protection-law-compliance-40769.html/)
- Competitors and pricing: [Amenitiz PMS list](https://amenitiz.com/en/blog/best-hotel-property-management-systems-in-2026), [Flux PMS cost](https://fluxpms.com/blog/how-much-does-a-hotel-pms-cost-in-2026), [Codingclave: India](https://codingclave.com/blog/best-hotel-management-software-india-2026), [Hotelogix India list](https://www.hotelogix.com/blog/hotel-management-software-india), [SoftwareSuggest India](https://www.softwaresuggest.com/hotel-management-software/india), [QloApps on GetApp](https://www.getapp.com/hospitality-travel-software/a/qloapps), [QloApps on FitGap](https://us.fitgap.com/products/050909/qloapps)
- Satisfaction and switching: [Hospitality Net: what hotels get wrong about changing tech](https://www.hospitalitynet.org/opinion/4128572/what-hotels-get-wrong-about-changing-tech-and-how-to-get-it-right), [HotelTechReport case study](https://hoteltechreport.com/news/the-fidi-hotel)
- Feature checklists: [RateGain](https://rategain.com/blog/property-management-system-features-2026-guide/), [Hotelogix checklist](https://www.hotelogix.com/blog/hotel-pms-checklist), [ELO PMS](https://www.elopms.com/blog/hotel-pms-features-checklist), [setupmyhotel: housekeeping checklist](https://setupmyhotel.com/hotel-formats/housekeeping-formats/housekeeping-functionalities-checklist-for-reviewing-hotel-software-or-pms/), [Unifocus](https://unifocus.com/property-asset-management-solutions/maintenance), [Newhotel housekeeping](https://www.newhotel.com/en/newhotel-housekeeper)
- Rate management: [SmartOrder: restriction types](https://www.smartorder.ai/resources/blog/hotel-rate-restrictions-explained/), [Apaleo rate plans](https://apaleo.zendesk.com/hc/en-us/articles/360010175080), [Little Hotelier rate plans](https://help-platform.littlehotelier.com/en/articles/10864277-rate-plans-frequently-asked-questions)
- City ledger: [RoomKey: city ledger](https://support.roomkeypms.com/a/1627594-city-ledger), [Infor hotel ledger report](https://docs.infor.com/hms/2026.10/en-us/hmsolh/s_t1424428555324.html), [eZee city ledger](https://ezeesupport.freshdesk.com/support/solutions/articles/9000089248-what-is-city-ledger-accounts-in-ezee-system-)
- Accounting: [Hotelogix Tally connector](https://www.hotelogix.com/marketplace/product/tally), [Aiosell](https://aiosell.com/?p=19725)
- F&B: [Petpooja: digital KOT](https://blog.petpooja.com/glossary/digital-kot/), [eResto](https://eresto.in/products/eresto-one)
- Guest communication: [WATI: WhatsApp for hotels](https://www.wati.io/blog/whatsapp-for-hotels/), [Telnyx](https://telnyx.com/resources/whatsapp-business-hospitality)
- Door locks: [Oracle OPERA lock integration](https://docs.oracle.com/en/industries/hospitality/integration-platform/psrko/G31641_01.pdf), [key-card cost guide](https://getsafeandsound.com/blog/hotel-room-key-card-system-cost/)
- Hosting model and security: [Hotel Online: cloud vs on-premise vs self-hosted](https://www.hotel-online.com/news/cloud-hosted-vs-on-premise-vs-self-hosted-vs-private-cloud-pms-all-platforms-have-advantages-which-is-right-for-you), [Hotel Online: ransomware and backups](https://www.hotel-online.com/news/keeping-your-data-safe-ransomware-crashes-and-backups-oh-my)
- KPIs: [HotelTechReport: hotel KPIs](https://hoteltechreport.com/it/news/hotel-kpis), [Hotel Online: top 10 KPI formulas](https://www.hotel-online.com/index.php/news/the-top-10-key-hotel-kpi-formulas)
- Booking engines and direct booking: [AxisRooms booking engine guide](https://blog.axisrooms.com/hotel-booking-engine-tips/), [SoftInn booking engines 2026](https://page.mysoftinn.com/en/hotel-booking-engines-in-2026-a-guide-for-hoteliers)
- Open-source business models: [Open core model](https://dev.to/ryandawsonuk/the-open-core-business-model-363n), [Baserow business model](https://baserow.io/blog/baserow-business-model)
