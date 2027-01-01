# Good first contributions

Each is small, testable and useful. Open an issue before starting so nobody duplicates work.

1. **A second language for the staff UI.** Extract the strings in `web/app.js` into a dictionary and add one translation. Keep money formatting in `Intl`.
2. **Professional-tax slabs for one Indian state** in `packs/IN.json` (`regions`), with the source cited in the pack's `verify` list. Needs someone who can confirm the figures.
3. **A country pack template filled in for your country**, kept as `draft`, with every figure's source listed.
4. **Print layout for your local invoice format** in `src/docs.js` (add a test that the required fields appear).
5. **Keyboard and screen-reader pass** on the front-desk screens; file what you find, then fix it.
6. **A small import tool** (CSV of rooms or guests into the database) with tests.
7. **Docker image verification:** build and run the Dockerfile and compose files and report or fix what breaks.
8. **A channel-manager bridge** for one provider, using the webhook link in [DISTRIBUTION.md](DISTRIBUTION.md). Larger; discuss first.
9. **Floor-plan extras:** an uploaded background image per floor, a printable floor plan, or saving and loading a layout as a template (all need tests for the placement rules in `src/floorplan.js`).
