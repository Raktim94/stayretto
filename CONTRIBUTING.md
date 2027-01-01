# Contributing

1. Open an issue first for anything larger than a bug fix.
2. Node.js 22.13+. There are no dependencies to install: `npm test` runs the suite.
3. Every change to money, availability, night audit or payroll needs a test in `test/hotel.test.js` that fails without the change.
4. Keep money in integer minor units and rates in basis points. Never use floating point for amounts.
5. Contributors must agree to license their work under AGPL-3.0 (a contributor licence agreement will be added before outside contributions are merged). Do not add runtime dependencies without discussing it; zero-dependency is a feature.
6. UI code must build DOM with `textContent` (the `h()` helper), never `innerHTML`, and must pass the strict CSP (no inline scripts or styles).
7. Keep the README honest: a feature goes under "What works today" only when it is tested or verified in the running UI; everything else goes to the roadmap.

## Where to start

See [docs/GOOD-FIRST-ISSUES.md](docs/GOOD-FIRST-ISSUES.md). Run `npm test` before every pull request; if you changed a screen, run `npm run test:e2e` (needs Playwright). By contributing you agree to license your work under AGPL-3.0. A contributor licence agreement will be added before outside code is merged, so the maintainer can also offer commercial licences.
