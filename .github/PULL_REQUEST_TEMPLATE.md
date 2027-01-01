## What and why

## Checks
- [ ] `npm test` passes; changes to money, availability, night audit or payroll come with a test that fails without the change
- [ ] Money stays in integer minor units; no floating point for amounts
- [ ] No new runtime dependency (or the discussion is linked)
- [ ] UI code builds DOM without `innerHTML` and passes the strict CSP (`npm run test:e2e` if you changed screens)
- [ ] README, docs and CHANGELOG say only what the code does; limits are stated next to features
- [ ] I agree my contribution is licensed under AGPL-3.0
