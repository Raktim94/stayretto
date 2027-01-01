# Compliance notes

**This is not legal, tax or accounting advice, and the software is not certified for any jurisdiction.** The notes below say what the software helps with, what it does not do, and which source figures still need checking against the official notification. Most figures were found on consultant or vendor web pages; the official sites could not be read when this was written.

## India (first target market)

| Topic | What the software does | What it does not do / must be checked |
|-------|------------------------|----------------------------------------|
| **GST on rooms** | Tax rules by department and price slab. Reported rule: rooms up to Rs 7,500 per night at 5% without input credit, above that 18% with credit (from 22 Sep 2025). Tax split into CGST + SGST, or IGST when the guest's state differs from your `home_state`. Invoice shows your GSTIN, guest GSTIN, SAC code, place of supply, tax by component. | Rates are **your entry**, not shipped as truth. The hotel-restaurant classification (daily tariff versus "specified premises") is contested between sources: confirm with your CA and the notification. |
| **E-invoicing** | Not built. Invoice data exports as CSV. | Reported: mandatory above Rs 5 crore turnover (B2B), 30-day reporting limit at Rs 10 crore. No IRN or QR code is generated. Confirm thresholds. |
| **Credit notes** | Numbered separately, linked to the invoice, capped at the invoice total. | Linking to GST returns is manual. |
| **Foreign guests (Form C)** | Registration fields (nationality, passport, visa, arrival from, next destination, purpose), registration card, **foreign-guest register CSV**. Guests can fill details online with consent. | **No submission to the Bureau of Immigration portal.** Reported duty: file within 24 hours of arrival for each foreign guest. The portal's current format and any API were not checked. |
| **Service charge** | Never added by default; an optional charge is applied only when the guest asks. | Reported consumer-protection rules bar automatic service charges; confirm the current position. |
| **Payroll** | Draft pack: EPF, ESI, salary TDS (see [PAYROLL.md](PAYROLL.md)). | PF wage ceiling is contested between sources (15,000 vs a reported 25,000). Professional tax slabs are not shipped. Old tax regime, perquisites, marginal relief and the 21 Nov 2025 labour-code wage definition are not modelled. |
| **Personal data (DPDP Act and Rules 2025)** | Consent capture on pre-check-in and guest profile; data export; erasure that keeps ledger rows but strips identity; retention candidate list; audit log; 2FA. | Reported: most duties apply from 13 May 2027, with a 72-hour detailed breach report and a 1-year log retention. You need a privacy notice, a retention policy and a breach runbook of your own. The software does not send breach notices. |
| **Restaurant licence** | Prints a free-text invoice footer where you can put your FSSAI number. | Not validated. |

## Other countries

No pack or tax logic exists beyond the generic engine. The generic pieces (named tax components, place of supply, SAC/HSN-style codes, invoice templates, credit notes, CSV exports, pack engine) are meant to be reusable. A pack for a country needs a local accountant's review before it is marked `reviewed`.

## Payment card data

The software never receives card numbers. For online payment, use a gateway's hosted page or payment link and the signed webhook; this normally keeps you in the lightest card-security questionnaire, but your acquirer decides, and you still need your own procedures. Do not type card numbers into notes fields.
