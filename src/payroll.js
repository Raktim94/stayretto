// Staff: attendance, overtime and payroll. Pay rules are configuration (components, overtime threshold),
// not hard-coded statutory logic: the hotel decides its own allowances and deductions with its accountant.
import { otherApprovers } from "./approvals.js";
import { AppError, addDays, audit, businessDate, getSetting, int, isDate, need, nightsBetween, tx } from "./db.js";
import { evaluatePack } from "./statutory.js";

const hoursBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 3600000;
const r2 = (n) => Math.round(n * 100) / 100;
const daysInMonth = (date) => new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 0)).getUTCDate();

export function clockIn(db, user, employeeId, at) {
  return tx(db, () => {
    const e = db.prepare("SELECT * FROM employees WHERE id = ? AND active = 1").get(employeeId);
    need(e, "Employee not found or inactive", 404, "not_found");
    need(!db.prepare("SELECT 1 FROM attendance WHERE employee_id = ? AND clock_out IS NULL").get(employeeId), "Already clocked in", 409, "conflict");
    const ts = at ?? new Date().toISOString();
    need(!Number.isNaN(Date.parse(ts)), "Invalid timestamp");
    const id = Number(db.prepare("INSERT INTO attendance (employee_id, business_date, clock_in) VALUES (?, ?, ?)").run(employeeId, at ? ts.slice(0, 10) : businessDate(db), ts).lastInsertRowid);
    audit(db, user?.id, "attendance.in", "employee", employeeId, { at: ts });
    return id;
  });
}

export function clockOut(db, user, employeeId, at) {
  return tx(db, () => {
    const open = db.prepare("SELECT * FROM attendance WHERE employee_id = ? AND clock_out IS NULL").get(employeeId);
    need(open, "Not clocked in", 409, "conflict");
    const ts = at ?? new Date().toISOString();
    need(Date.parse(ts) > Date.parse(open.clock_in), "Clock-out must be after clock-in");
    need(hoursBetween(open.clock_in, ts) <= 20, "Shift longer than 20 hours; ask a manager to correct it", 409, "shift_too_long");
    db.prepare("UPDATE attendance SET clock_out = ? WHERE id = ?").run(ts, open.id);
    audit(db, user?.id, "attendance.out", "employee", employeeId, { at: ts });
    return { id: open.id, hours: r2(hoursBetween(open.clock_in, ts)) };
  });
}

function computePayslip(db, emp, start, end) {
  const threshold = Number(getSetting(db, "ot_daily_threshold_hours"));
  const workingDays = Number(getSetting(db, "payroll_working_days"));
  const periodDays = nightsBetween(start, end) + 1;
  const rows = db.prepare("SELECT business_date d, clock_in, clock_out FROM attendance WHERE employee_id = ? AND business_date BETWEEN ? AND ? AND clock_out IS NOT NULL").all(emp.id, start, end);
  const byDay = {};
  for (const r of rows) byDay[r.d] = (byDay[r.d] ?? 0) + hoursBetween(r.clock_in, r.clock_out); // overnight shifts stay on the day they began
  let regular = 0, overtime = 0;
  for (const h of Object.values(byDay)) { regular += Math.min(h, threshold); overtime += Math.max(0, h - threshold); }
  const warnings = [];
  let base, otPay, unpaid = 0;
  if (emp.pay_type === "hourly") {
    base = Math.round(regular * emp.base_amount);
    otPay = Math.round((overtime * emp.base_amount * emp.ot_multiplier_bp) / 10000);
  } else {
    unpaid = db.prepare("SELECT COUNT(*) c FROM leaves WHERE employee_id = ? AND type = 'unpaid' AND date BETWEEN ? AND ?").get(emp.id, start, end).c;
    const prorated = Math.round((emp.base_amount * periodDays) / daysInMonth(start));
    base = Math.max(0, prorated - Math.round((emp.base_amount * unpaid) / daysInMonth(start)));
    otPay = Math.round((overtime * (emp.base_amount / (workingDays * threshold)) * emp.ot_multiplier_bp) / 10000);
  }
  const comps = db.prepare("SELECT * FROM pay_components WHERE employee_id = ?").all(emp.id).map((c) => ({
    name: c.name, type: c.type, amount: c.calc === "fixed" ? c.value : Math.round((base * c.value) / 10000) }));
  const earnings = comps.filter((c) => c.type === "earning").reduce((s, c) => s + c.amount, 0);
  const deductions = comps.filter((c) => c.type === "deduction").reduce((s, c) => s + c.amount, 0);
  const gross = base + otPay + earnings;
  const stat = evaluatePack(db, emp, { basic: base, gross });
  warnings.push(...stat.warnings);
  const statEmployee = stat.employee.reduce((a, x) => a + x.amount, 0), statEmployer = stat.employer.reduce((a, x) => a + x.amount, 0);
  const net = gross - deductions - statEmployee;
  if (net < 0) warnings.push("Deductions exceed gross pay");
  if (emp.pay_type === "hourly" && rows.length === 0) warnings.push("No attendance recorded in this period");
  return { regular_hours: r2(regular), overtime_hours: r2(overtime), base_pay: base, overtime_pay: otPay, earnings, deductions: deductions + statEmployee, gross, net,
    employer_cost: gross + statEmployer, statutory: JSON.stringify({ pack: stat.meta, applied: stat.applied, employee: stat.employee, employer: stat.employer }),
    detail: JSON.stringify({ days_worked: Object.keys(byDay).length, unpaid_leave_days: unpaid, components: comps, warnings }) };
}

export function createOrRecalcRun(db, user, { period_start, period_end, run_id }) {
  return tx(db, () => {
    need(isDate(period_start) && isDate(period_end) && period_end >= period_start, "Invalid payroll period");
    need(nightsBetween(period_start, period_end) <= 62, "Payroll period is limited to 62 days");
    const overlap = db.prepare("SELECT id FROM payroll_runs WHERE status = 'finalized' AND period_start <= ? AND period_end >= ? AND id != ?").get(period_end, period_start, run_id ?? 0);
    need(!overlap, `Period overlaps finalized payroll run #${overlap?.id}`, 409, "overlap");
    let id = run_id;
    if (id) {
      const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(id);
      need(run, "Payroll run not found", 404, "not_found");
      need(run.status === "draft", "Run is finalized", 409, "finalized");
      db.prepare("DELETE FROM payslips WHERE run_id = ?").run(id);
      db.prepare("UPDATE payroll_runs SET period_start = ?, period_end = ? WHERE id = ?").run(period_start, period_end, id);
    } else {
      id = Number(db.prepare("INSERT INTO payroll_runs (period_start, period_end, created_at, created_by) VALUES (?, ?, ?, ?)").run(period_start, period_end, new Date().toISOString(), user?.id ?? null).lastInsertRowid);
    }
    const ins = db.prepare(`INSERT INTO payslips (run_id, employee_id, regular_hours, overtime_hours, base_pay, overtime_pay, earnings, deductions, gross, net, detail, employer_cost, statutory)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of db.prepare("SELECT * FROM employees WHERE active = 1 ORDER BY id").all()) {
      const p = computePayslip(db, e, period_start, period_end);
      ins.run(id, e.id, p.regular_hours, p.overtime_hours, p.base_pay, p.overtime_pay, p.earnings, p.deductions, p.gross, p.net, p.detail, p.employer_cost, p.statutory);
    }
    audit(db, user?.id, "payroll.draft", "payroll_run", id, { period_start, period_end });
    return runDetail(db, id);
  });
}

export function finalizeRun(db, user, runId) {
  return tx(db, () => {
    const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(runId);
    need(run, "Payroll run not found", 404, "not_found");
    need(run.status === "draft", "Run is already finalized", 409, "finalized");
    // four-eyes: the person who prepared the run may not also finalize it, as long as someone else is able to
    need(!(run.created_by && run.created_by === user?.id && otherApprovers(db, user.id).length > 0), "Payroll must be finalized by a different person than the one who prepared it", 403, "four_eyes");
    const open = db.prepare(
      `SELECT e.name FROM attendance a JOIN employees e ON e.id = a.employee_id
       WHERE a.clock_out IS NULL AND a.business_date BETWEEN ? AND ?`).all(run.period_start, run.period_end);
    if (open.length) throw new AppError(`Close open shifts before finalizing: ${open.map((o) => o.name).join(", ")}`, 409, "open_shifts");
    createOrRecalcRun(db, user, { period_start: run.period_start, period_end: run.period_end, run_id: runId }); // refresh numbers one last time
    db.prepare("UPDATE payroll_runs SET status = 'finalized', finalized_at = ? WHERE id = ?").run(new Date().toISOString(), runId);
    audit(db, user?.id, "payroll.finalize", "payroll_run", runId);
    return runDetail(db, runId);
  });
}

export function runDetail(db, runId) {
  const run = db.prepare("SELECT * FROM payroll_runs WHERE id = ?").get(runId);
  need(run, "Payroll run not found", 404, "not_found");
  run.payslips = db.prepare("SELECT p.*, e.name, e.department FROM payslips p JOIN employees e ON e.id = p.employee_id WHERE run_id = ? ORDER BY e.name").all(runId)
    .map((p) => ({ ...p, detail: JSON.parse(p.detail), statutory: p.statutory ? JSON.parse(p.statutory) : null }));
  run.totals = run.payslips.reduce((t, p) => ({ gross: t.gross + p.gross, deductions: t.deductions + p.deductions, net: t.net + p.net, employer_cost: t.employer_cost + p.employer_cost }), { gross: 0, deductions: 0, net: 0, employer_cost: 0 });
  return run;
}

export function addLeave(db, user, employeeId, date, type) {
  need(isDate(date) && ["paid", "unpaid"].includes(type), "date and type (paid|unpaid) required");
  db.prepare("INSERT INTO leaves (employee_id, date, type) VALUES (?, ?, ?) ON CONFLICT(employee_id, date) DO UPDATE SET type = excluded.type").run(employeeId, date, type);
  audit(db, user?.id, "leave.set", "employee", employeeId, { date, type });
}
