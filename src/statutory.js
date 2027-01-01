// Country packs: statutory payroll rules as data. The engine is generic; each pack declares its rules, its review status
// and what must still be verified. A pack in "draft" status is never applied until the owner acknowledges that in Settings,
// and every payslip records the pack code, version and status that produced it.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSetting, need } from "./db.js";

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), "..", "packs");

export function listPacks() {
  const dirs = [BUNDLED, process.env.PACKS_DIR].filter((d) => d && existsSync(d));
  const out = [];
  for (const d of dirs) for (const f of readdirSync(d).filter((x) => x.endsWith(".json"))) {
    try { const p = JSON.parse(readFileSync(join(d, f), "utf8")); out.push({ code: p.code, name: p.name, status: p.status, version: p.version, currency: p.currency, verify: p.verify ?? [], file: join(d, f) }); } catch { /* skip invalid */ }
  }
  return out;
}

export function loadPack(code) {
  if (!code) return null;
  const meta = listPacks().find((p) => p.code === code);
  need(meta, `Country pack "${code}" not found`, 404, "not_found");
  return JSON.parse(readFileSync(meta.file, "utf8"));
}

const rupees = (n) => Math.round(n);

function baseOf(rule, amounts) {
  const b = rule.base === "gross" ? amounts.gross : amounts.basic;
  return rule.ceiling != null ? Math.min(b, rule.ceiling) : b;
}

function eligible(rule, amounts) {
  const c = rule.applies_if ?? {};
  if (c.max_gross != null && amounts.gross > c.max_gross) return false;
  if (c.min_gross != null && amounts.gross < c.min_gross) return false;
  if (c.max_basic != null && amounts.basic > c.max_basic) return false;
  return true;
}

function annualSlabTax(rule, monthlyGross) {
  const annual = monthlyGross * (rule.months ?? 12) - (rule.standard_deduction ?? 0);
  const taxable = Math.max(0, annual);
  let tax = 0, prev = 0;
  for (const s of rule.slabs) {
    const top = s.upto ?? Infinity;
    if (taxable > prev) tax += (Math.min(taxable, top) - prev) * s.rate_bp / 10000;
    prev = top;
  }
  if (rule.rebate_up_to != null && taxable <= rule.rebate_up_to) tax = 0;
  tax = tax * (10000 + (rule.cess_bp ?? 0)) / 10000;
  return rupees(tax / (rule.months ?? 12));
}

/** Returns { employee: [{id,name,amount}], employer: [...], applied, warnings[], meta } for one employee. */
export function evaluatePack(db, emp, amounts) {
  const code = getSetting(db, "payroll_pack");
  const none = { employee: [], employer: [], applied: false, warnings: [], meta: null };
  if (!code) return none;
  const pack = loadPack(code);
  const meta = { code: pack.code, version: pack.version, status: pack.status };
  const ack = getSetting(db, "payroll_pack_ack") === "1";
  if (pack.status !== "reviewed" && !ack) return { ...none, meta, warnings: [`Country pack ${pack.code} is a ${pack.status}. Statutory deductions were NOT applied. Review it with your accountant, then acknowledge it in Settings.`] };
  const warnings = [];
  if (pack.status !== "reviewed") warnings.push(`Statutory deductions come from ${pack.code} pack v${pack.version} (${pack.status}); verify before paying staff.`);
  if (pack.currency && pack.currency !== getSetting(db, "currency")) warnings.push(`Pack currency ${pack.currency} differs from hotel currency ${getSetting(db, "currency")}.`);
  const exempt = new Set(String(emp.statutory_exempt ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const region = emp.region || getSetting(db, "payroll_region");
  const employee = [], employer = [];
  for (const rule of pack.rules) {
    if (exempt.has(rule.id) || !eligible(rule, amounts)) continue;
    let amount = 0;
    if (rule.kind === "percent") amount = rupees(baseOf(rule, amounts) * rule.rate_bp / 10000);
    else if (rule.kind === "fixed") amount = rule.amount;
    else if (rule.kind === "slab_by_region") {
      const slabs = rule.regions?.[region];
      if (!slabs) { warnings.push(`${rule.name}: no slabs configured for region "${region || "(none)"}"; not applied.`); continue; }
      const b = baseOf(rule, amounts);
      amount = slabs.find((s) => s.upto == null || b <= s.upto)?.amount ?? 0;
    } else if (rule.kind === "annual_slab") amount = annualSlabTax(rule, amounts.gross);
    else { warnings.push(`Unknown rule kind ${rule.kind} (${rule.id})`); continue; }
    if (amount > 0) (rule.side === "employer" ? employer : employee).push({ id: rule.id, name: rule.name, amount });
  }
  return { employee, employer, applied: true, warnings, meta };
}
