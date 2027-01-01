// Printable group quote / contract (#18): block and rates, cut-off, deposit schedule, attrition, cancellation, signature lines.
// The wording of the terms is the hotel's own (contract_terms). This software does not supply legal text and the document says so.
import { audit, eachNight, getSetting, need } from "./db.js";
import { esc, fmt, letterhead, page } from "./docs.js";
import { attritionReport, depositStatus, groupDetail, stageOf } from "./groups.js";
import { defaultPolicy, policyText } from "./policy.js";

export function groupContractHtml(db, id, user = null) {
  const d = groupDetail(db, id), g = d.group;
  need(g.status !== "cancelled", "This group is cancelled", 409, "conflict");
  const money = fmt(db), stage = stageOf(g), nights = [...eachNight(g.arrival, g.departure)].length;
  const contact = g.contact_guest_id ? db.prepare("SELECT name, phone, email FROM guests WHERE id = ?").get(g.contact_guest_id) : null;
  const title = stage === "definite" ? "Group contract" : "Group quote";
  const blockRows = d.blocks.map((b) => `<tr><td>${esc(b.type)}</td><td class="num">${b.rooms}</td><td class="num">${b.rooms * nights}</td><td class="num">${money(b.rate)}</td><td class="num">${money(b.rate * b.rooms * nights)}</td></tr>`).join("");
  const total = d.blocks.reduce((a, b) => a + b.rate * b.rooms * nights, 0);
  const dep = depositStatus(db, g), at = attritionReport(db, g);
  const attrition = at.clause
    ? `<p>The group commits to ${d.blocks.reduce((a, b) => a + b.rooms * nights, 0)} room nights. It may use up to ${at.allowed_shortfall_bp / 100}% fewer without charge. Room nights short of that allowance, counted on ${esc(at.assess_on)}, are charged at ${at.charge_bp / 100}% of the block rate.</p>`
    : "<p>No attrition clause: the group is not charged for rooms it does not use, other than as the cancellation terms below say.</p>";
  const terms = g.contract_terms.trim() ? `<p style="white-space:pre-wrap">${esc(g.contract_terms)}</p>` : `<p>${esc(policyText(defaultPolicy(db), money))} <em>(The hotel's standard booking terms. The hotel has not written group-specific terms.)</em></p>`;
  audit(db, user?.id, "group.document", "group", id, { stage });
  return page(`${title} ${g.code}`, `${letterhead(db)}<h2>${title} · ${esc(g.code)}</h2>
    <p class="small">Status: ${esc(stage)}${stage !== "definite" ? " (this is a quote, not a confirmed booking)" : ""}</p>
    <table class="card"><tr><th>Group</th><td>${esc(g.name)}</td></tr><tr><th>Contact</th><td>${esc(contact?.name ?? "")} ${esc(contact?.email ?? "")} ${esc(contact?.phone ?? "")}</td></tr>
    <tr><th>Stay</th><td>${esc(g.arrival)} to ${esc(g.departure)} (${nights} night${nights === 1 ? "" : "s"})</td></tr>
    <tr><th>Rooms held until</th><td>${g.cutoff_date ? esc(g.cutoff_date) + ". Rooms not yet assigned to named guests after this date return to general sale." : "No cut-off date set"}</td></tr></table>
    <h3>Room block and rates</h3><table class="lines"><thead><tr><th>Room type</th><th class="num">Rooms</th><th class="num">Room nights</th><th class="num">Rate / night</th><th class="num">Total</th></tr></thead><tbody>${blockRows}</tbody>
    <tfoot><tr><td colspan="4"><b>Room revenue for the full block</b></td><td class="num"><b>${money(total)}</b></td></tr></tfoot></table>
    <p class="small">Rates are before tax unless the hotel states otherwise. Taxes are added as the law requires at the time of stay.</p>
    <h3>Deposit schedule</h3>${dep.instalments.length ? `<table class="lines"><thead><tr><th>#</th><th>Due</th><th>For</th><th class="num">Amount</th></tr></thead><tbody>${dep.instalments.map((x) => `<tr><td>${x.seq}</td><td>${esc(x.due_date)}</td><td>${esc(x.label)}</td><td class="num">${money(x.amount)}</td></tr>`).join("")}</tbody></table>${g.auto_release_unpaid ? `<p class="small">If an instalment is more than ${g.release_grace_days} day(s) overdue, the hotel may release rooms not yet assigned to named guests.</p>` : ""}` : "<p>No deposit schedule.</p>"}
    <h3>Attrition</h3>${attrition}
    <h3>Cancellation and other terms</h3>${terms}
    <p class="small">The terms above are the hotel's own words. Have them reviewed by a lawyer before use; this software supplies no legal advice.</p>
    <div class="sig"><p>For the group: name, signature, date</p></div><div class="sig"><p>For ${esc(getSetting(db, "hotel_name"))}: name, signature, date</p></div>`);
}
