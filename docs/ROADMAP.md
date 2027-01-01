# Roadmap

## Done so far (audit 2026-12, Phase 0: security and integrity)

Login throttling and async hashing (#6), trusted-proxy handling, online booking holds, dedupe and Turnstile hook (#7), backups with encryption, restore test and off-site copy (#8), SSRF guard (#9), session controls and Secure cookies (#10), tamper-evident audit log (#11), identity-data encryption (#12), health endpoints and graceful shutdown (#13), time zone, scheduled night audit and reopen (#14), custom roles and four-eyes approvals (#15), per-hotel throttles (#16). Each has an honest list of what was **not** verified in [SECURITY-REVIEW.md](SECURITY-REVIEW.md) and in the GitHub issue.

Phase 1 (front office) and parts of Phase 2 followed: check-in wizard and check-out checklist (#71), room features, connecting rooms, auto-assign and drag-to-extend (#17), group blocks with rooming-list import and a master bill (#18), packages and meal plans (#19), early/late fees and upgrades (#22), occupancy and length-of-stay pricing with a rate grid and bulk edit (#26), guest tags, companions and a consent ledger (#21), a ledger roll-forward in the audit pack (#23), booking terms frozen at booking time and a default-terms screen (#20), a Stripe adapter that has never been run against Stripe (#27), rates and restrictions in the channel feed without any provider bridge (#32), online extras, a deposit link and an embeddable booking page (#33), and a multi-process never-oversell test (#60). Each has an honest "not built / not verified" list in [SECURITY-REVIEW.md](SECURITY-REVIEW.md) and on its GitHub issue.

Still open from Phase 0: per-hotel backups, domain verification and process isolation (#16); other personal fields and per-role reveal (#12); CAPTCHA beyond the hook (#6); testing the Turnstile widget, S3 and SFTP against real services (#7, #8).

## Next (nothing below exists yet)

Order reflects the research findings and will change with feedback from real hotels.

1. **A pilot hotel running in parallel for a month.** Everything else is guesswork until then.
2. **Channel-manager bridge** to one provider (the integration surface already exists, and the signed feed now carries rates and restrictions; the provider adapter itself does not exist); then OTA-specific content such as photos and policies through that provider.
3. **Payment gateway** link creation and refunds for one gateway, on top of the signed webhook.
4. **Reviewed country packs**: India first (professional tax by state, old regime, labour-code wage definition, e-invoicing IRN/QR, Form C portal helper), then the next target country, each reviewed by a local accountant.
5. **Non-technical installer** (Windows and Linux packages with automatic start and update) and a verified Docker image.
6. **Hosted plan operations**: sign-up, billing, plan limits, operator console, per-hotel scheduled backups and jobs.
7. Waitlist, packages, group deposit schedules and attrition (group blocks, rooming-list import and a master bill exist).
8. Tally and other accounting exports; bank-statement reconciliation.
9. Housekeeping on phones (offline-tolerant), minibar and linen inventory, preventive maintenance schedules.
10. Kitchen display, thermal-printer direct printing, table maps, happy-hour pricing, banquets and events.
11. Multi-property reporting, translations, right-to-left layouts, accessibility audit with screen readers.
12. Door-lock and telephony integrations through aggregators.

## Decisions recorded (owner defaults, change them if you disagree)

- **Channel manager aggregator: Channex.** Chosen because it publishes open API documentation (docs.channex.io) and a separate staging server, with a documented ARI push, booking-revision feed and signed webhooks. The adapter is `src/channels/channex.js` and has never been run against Channex. Other aggregators can be added next to it over the same neutral feed.
- **Public booking page languages:** en, es, hi, de, fr; all non-English strings are machine-written drafts and show a visible "draft" notice.
- **Display currencies:** rates typed by the owner, never fetched; charging stays in the hotel currency.
