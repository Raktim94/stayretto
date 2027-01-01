# Pilot plan: one real hotel, one month, in parallel

Until a real hotel has used this, every claim in the README is a claim about code, not about hotels. This is the plan for finding out.

## Pick the right hotel
10 to 40 rooms, a restaurant, an owner or manager willing to give feedback weekly, and a current system they will keep running throughout. Prefer a property that sells mostly direct (the channel-manager gap would otherwise dominate the pilot).

## Week 0: set up (half a day with the manager)
1. Install on a machine at the hotel; set `BACKUP_DIR` and an off-site copy; turn on two-factor for the owner.
2. Enter room types, rooms, rates, tax rules (confirmed by their accountant), menu, tables, staff.
3. Run `npm run backup`, then **restore it on another computer** to prove it works.

## Weeks 1 to 4: run both systems
- Enter every booking, check-in, check-out, restaurant bill and attendance record in **both** systems.
- Each night after night audit, compare: occupancy, room revenue, tax, restaurant revenue, cash counted, outstanding balances. Record every difference and its cause.
- Weekly 30-minute call: what was slow, confusing or missing? Use the "Hotel feedback" issue template.

## What counts as success
- Daily totals match the old system for 20 consecutive days, or each difference is explained and fixed.
- Front-desk staff complete check-in, check-out, restaurant room charge and night audit unaided by week 2.
- The accountant accepts the invoice and tax output, or lists exactly what must change.
- A restore from backup has been tested.
- The manager says what they would pay for, and what stops them switching.

## What to measure
Time to check a guest in and out; number of corrections (reversals and credit notes) per week; support questions per day; errors found by the accountant; feedback items by category.

## Stop conditions
Any lost or wrong money figure, or any data loss, stops the pilot until the cause is fixed and a test added.
