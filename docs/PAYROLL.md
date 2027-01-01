# Payroll guide

Pay rules are configuration. NodeDR Hotel is **not** a statutory-compliance service: country packs are data files that someone must review. Read [COMPLIANCE.md](COMPLIANCE.md).

## Attendance

Clock in and out per employee. A shift belongs to the **day it started**, so a 22:00 to 06:00 night shift is one shift on the first day. Shifts over 20 hours are rejected as probable mistakes.

## Calculation (per employee, per period)

- **Daily hours** = sum of that day's closed shifts. Hours up to the overtime threshold (setting, default 8) are regular; the rest is overtime.
- **Hourly staff**: base = regular hours x rate; overtime = overtime hours x rate x multiplier (default 1.5).
- **Monthly staff**: base = salary x period days / days in the first month of the period, less salary x unpaid-leave days / days in that month. Overtime rate = salary / (payroll working days x threshold), default 26 x 8.
- **Components**: per-employee earnings and deductions, a fixed amount or a percentage (basis points) of base pay. Add them in Staff > Allowance / Deduction.
- **Statutory rules** from the selected country pack are added after that (below).
- **Gross** = base + overtime + earnings. **Net** = gross - deductions - employee statutory. **Employer cost** = gross + employer statutory.

## Worked example (from the tests)

Hourly employee, rate 10.00. Works 22:00 to 08:00 (10 h) on the 10th and 09:00 to 17:00 (8 h) on the 12th. Allowance 50.00, deduction 12% of base: regular 16 h = 160.00, overtime 2 h x 10.00 x 1.5 = 30.00, allowance 50.00, gross 240.00; deduction 19.20; net 220.80.

## Country packs

A pack is a JSON file in `packs/` (or in `PACKS_DIR`) with rules of these kinds: `percent` (of basic or gross, with an optional wage ceiling and eligibility limits), `fixed`, `slab_by_region` (for example state-wise taxes) and `annual_slab` (progressive income tax annualised from the month's pay, with a standard deduction, rebate and cess). Each rule is for the `employee` or the `employer`. A pack declares `status` (`draft` or `reviewed`), a `version`, and a `verify` list of things a reviewer must confirm.

- A **draft** pack is **not applied** until the owner ticks the acknowledgement in Staff > Country pack. Every payslip records the pack code, version and status that produced it and prints it on the payslip.
- Rules can be switched off per employee (`statutory_exempt`, comma-separated rule ids).
- `packs/EXAMPLE.json` is a template with invented numbers; `packs/IN.json` is a **draft** India pack: PF, ESI and salary TDS (new regime, FY 2025-26 as commonly published) with professional tax left empty because it is state-specific. Its `verify` list names what to check. Read it before use.

## Runs

Create a **draft** for a period (up to 62 days); recalculate as often as needed. **Finalize** is refused while any shift in the period is open; afterwards payslips cannot change (a database trigger enforces this) and finalized runs cannot overlap. Print payslips and download the bank-transfer CSV from a finalized run.
