// Groups: blocks of rooms for weddings, tours and conferences. List, create, block and pickup, rooming-list import (paste or CSV file),
// members, master bill. Built with h() and textContent only.
import { h, formDialog, confirmDialog, askDialog } from "./ui.js";

let open = null; // id of the group being viewed

const pill = (s) => h("span", { class: "pill " + ({ definite: "ok", quoted: "warn", tentative: "warn", cancelled: "bad" }[s] ?? "") }, s);

export async function groupsView(c) {
  const out = h("div", {});
  if (open) { try { return await detail(c, out); } catch (e) { open = null; c.toast(e.message, true); } }
  const list = await c.api("/api/groups");
  out.append(h("div", { class: "dash-head" }, h("div", {}, h("h2", {}, "Groups"), h("p", { class: "muted" }, "A block holds rooms for a group until its cut-off date. Guests are added from a rooming list at the block rate.")),
    c.can("stays") ? h("div", { class: "actions" }, h("button", { class: "btn", type: "button", onclick: () => create(c) }, "New group")) : null));
  out.append(list.length ? h("div", { class: "card" }, h("table", {}, h("thead", {}, h("tr", {}, ["Code", "Group", "Stay", "Cut-off", "Rooms", "Status", ""].map((x) => h("th", {}, x)))),
    h("tbody", {}, list.map((g) => h("tr", {}, h("td", {}, g.code), h("td", {}, g.name), h("td", {}, `${g.arrival} → ${g.departure}`), h("td", {}, g.cutoff_date ?? "—"), h("td", {}, `${g.rooms_picked_up} of ${g.rooms_blocked} picked up`), h("td", {}, pill(g.stage ?? g.status)),
      h("td", {}, h("button", { class: "btn sm alt", type: "button", onclick: () => { open = g.id; c.render(); } }, "Open"))))))) : h("p", { class: "muted" }, "No groups yet."));
  return out;
}

async function create(c) {
  const types = await c.api("/api/room-types");
  const t0 = types[0];
  const v = await formDialog({ title: "New group", wide: true, submit: "Create group", intro: "One block to start; add more room types afterwards.",
    fields: [{ name: "name", label: "Group name", required: true }, { name: "contact_name", label: "Contact person", half: true }, { name: "contact_email", label: "Contact email", type: "email", half: true },
      { name: "arrival", label: "Arrival", type: "date", value: c.today(), min: c.today(), required: true, half: true }, { name: "departure", label: "Departure", type: "date", required: true, half: true },
      { name: "cutoff_date", label: "Cut-off date (unpicked rooms go back on sale after it)", type: "date" },
      { name: "room_type_id", label: "Room type", options: types.map((t) => [t.id, t.name]), value: t0?.id, half: true }, { name: "rooms", label: "Rooms", type: "number", min: 1, value: 5, required: true, half: true },
      { name: "rate", label: "Group rate per night", type: "number", step: "any", min: 0, required: true, value: t0 ? c.major(t0.base_rate) : "" },
      { name: "master", label: "Bill room nights to one master bill", check: true }],
    validate: (x) => (x.departure <= x.arrival ? "Departure must be after arrival" : null) });
  if (!v) return;
  try {
    const g = await c.api("/api/groups", "POST", { name: v.name, contact_name: v.contact_name, contact_email: v.contact_email, arrival: v.arrival, departure: v.departure, cutoff_date: v.cutoff_date || null,
      master_room_billing: v.master, blocks: [{ room_type_id: +v.room_type_id, rooms: +v.rooms, rate: c.toMinor(v.rate) }] });
    c.toast(`Group ${g.code} created`); open = g.id; await c.render();
  } catch (e) { c.toast(e.message, true); }
}

async function detail(c, out) {
  const d = await c.api(`/api/groups/${open}`), g = d.group, can = c.can("stays") && g.status !== "cancelled";
  const refresh = async () => c.render();
  const run = (fn, ok) => async () => { try { const r = await fn(); if (ok) c.toast(typeof ok === "function" ? ok(r) : ok); await refresh(); } catch (e) { if (e.message !== "Cancelled") c.toast(e.message, true); } };
  out.append(h("div", { class: "dash-head" }, h("div", {}, h("h2", {}, `${g.name} `, pill(g.stage ?? g.status)), h("p", { class: "muted" }, `${g.code} · ${g.arrival} → ${g.departure}${g.cutoff_date ? ` · cut-off ${g.cutoff_date}${g.holding ? ` (${g.days_to_cutoff} day${g.days_to_cutoff === 1 ? "" : "s"} left)` : " (passed: unpicked rooms released)"}` : " · no cut-off"}`)),
    h("div", { class: "actions" }, h("button", { class: "btn alt", type: "button", onclick: () => { open = null; c.render(); } }, "All groups"),
      can && g.stage === "tentative" ? h("button", { class: "btn", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}`, "PATCH", { status: "quoted" }), "Marked as quoted") }, "Mark quoted") : null,
      can && g.stage === "quoted" ? h("button", { class: "btn", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}`, "PATCH", { status: "definite" }), "Marked definite") }, "Mark definite") : null,
      can && g.stage === "quoted" ? h("button", { class: "btn alt", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}`, "PATCH", { status: "tentative" }), "Back to tentative") }, "Back to tentative") : null,
      can && g.stage === "definite" ? h("button", { class: "btn alt", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}`, "PATCH", { status: "quoted" }), "Reopened as quoted") }, "Reopen as quoted") : null,
      g.status !== "cancelled" ? h("a", { class: "btn alt", href: `/api/documents/group/${g.id}`, target: "_blank", rel: "noopener" }, g.stage === "definite" ? "Contract" : "Quote") : null,
      can ? h("button", { class: "btn alt", type: "button", onclick: run(async () => { const cutoff = await askDialog("Cut-off date (empty for none)", g.cutoff_date ?? "", { type: "date" }).catch(() => null); if (cutoff === null) throw new Error("Cancelled"); return c.api(`/api/groups/${g.id}`, "PATCH", { cutoff_date: cutoff }); }, "Cut-off updated") }, "Change cut-off") : null,
      can ? h("button", { class: "btn danger sm", type: "button", onclick: run(async () => { const v = await formDialog({ title: `Cancel ${g.code}`, intro: "Unarrived guests are cancelled with no fee and the block is released. Guests already in house stay.", fields: [{ name: "reason", label: "Reason", required: true }], submit: "Cancel group", danger: true }); if (!v) throw new Error("Cancelled"); return c.api(`/api/groups/${g.id}/cancel`, "POST", { reason: v.reason }); }, (r) => `Group cancelled (${r.cancelled_members} guests)`) }, "Cancel group") : null)));
  out.append(h("div", { class: "card" }, h("h3", {}, "Blocks and pickup"),
    h("table", {}, h("thead", {}, h("tr", {}, ["Room type", "Block", "Picked up", "Left", "Rate / night"].map((x) => h("th", {}, x)))),
      h("tbody", {}, d.blocks.map((b) => h("tr", {}, h("td", {}, b.type), h("td", {}, b.rooms), h("td", {}, b.picked_peak), h("td", {}, b.rooms - b.picked_peak), h("td", {}, c.money(b.rate)))))),
    can ? h("p", {}, h("button", { class: "btn alt sm", type: "button", onclick: run(async () => {
      const types = await c.api("/api/room-types");
      const v = await formDialog({ title: "Add or change a block", fields: [{ name: "room_type_id", label: "Room type", options: types.map((t) => [t.id, t.name]) }, { name: "rooms", label: "Rooms (0 removes the block)", type: "number", min: 0, required: true }, { name: "rate", label: "Rate per night", type: "number", step: "any", min: 0, required: true }], submit: "Save block" });
      if (!v) throw new Error("Cancelled"); return c.api(`/api/groups/${g.id}/block`, "PUT", { room_type_id: +v.room_type_id, rooms: +v.rooms, rate: c.toMinor(v.rate) });
    }, "Block saved") }, "Add or change a block")) : null));
  out.append(h("div", { class: "card" }, h("h3", {}, "Master bill"), h("p", { class: "muted" }, g.master_room_billing ? "Room nights of every guest in this group are posted here. Guests keep their own bill for extras." : "Room nights go on each guest's own bill. Switch this on to bill the group once."),
    h("p", {}, h("button", { class: "btn sm", type: "button", onclick: () => c.masterFolio(g) }, "Open the full master bill"), " "),
    h("p", {}, `Balance ${c.money(d.master_balance)} `, h("a", { href: `/api/documents/invoice/${g.master_folio_id}`, target: "_blank", rel: "noopener" }, "Print statement")),
    can ? h("p", {}, h("button", { class: "btn alt sm", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}`, "PATCH", { master_room_billing: !g.master_room_billing }), g.master_room_billing ? "Room nights now go on guests' own bills" : "Room nights now go on the master bill") }, g.master_room_billing ? "Bill guests individually" : "Bill rooms to the master bill"), " ",
      h("button", { class: "btn alt sm", type: "button", onclick: run(async () => { const v = await formDialog({ title: "Payment on the master bill", fields: [{ name: "amount", label: "Amount", type: "number", step: "any", min: 0, required: true }, { name: "method", label: "Method", options: [["bank", "Bank transfer"], ["card", "Card"], ["cash", "Cash"], ["upi", "UPI"]] }], submit: "Record payment" }); if (!v) throw new Error("Cancelled"); return c.api(`/api/folios/${g.master_folio_id}/payments`, "POST", { method: v.method, amount: c.toMinor(v.amount) }); }, "Payment recorded") }, "Record payment")) : null));
  out.append(routingCard(c, d, g, can, run), depositCard(c, d, g, can, run), attritionCard(c, d, g, can, run));
  if (can) {
    const area = h("textarea", { rows: 6, "aria-label": "Rooming list", placeholder: "guest_name,room_type,adults,email\nAnita Rao,Standard,2,anita@example.com" });
    const file = h("input", { type: "file", accept: ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "aria-label": "Choose a CSV or Excel (.xlsx) file" });
    let xlsx64 = null;
    const upd = h("input", { type: "checkbox", id: "reimport" });
    file.addEventListener("change", async () => {
      const f = file.files?.[0]; xlsx64 = null; if (!f) return;
      if (/\.xlsx$/i.test(f.name)) { const bytes = new Uint8Array(await f.arrayBuffer()); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); xlsx64 = btoa(bin); area.value = ""; area.placeholder = `Excel file chosen: ${f.name}. Press "Check the list".`; }
      else { area.placeholder = ""; area.value = await f.text(); }
    });
    const msg = h("p", { class: "muted", role: "status" });
    const go = (dry) => async () => {
      msg.textContent = ""; msg.className = "muted";
      try { const r = await c.api(`/api/groups/${g.id}/rooming-list`, "POST", { ...(xlsx64 ? { xlsx_base64: xlsx64 } : { csv: area.value }), dry_run: dry, update: upd.checked }); if (dry) { msg.textContent = `Looks good: ${r.created} to add, ${r.updated} to change, ${r.unchanged} unchanged.`; } else { c.toast(`${r.created.length} added, ${r.updated.length} changed`); await refresh(); } }
      catch (e) { msg.className = "err"; msg.textContent = e.message; if (e.errors) msg.append(h("ul", {}, e.errors.slice(0, 20).map((x) => h("li", {}, `Row ${x.row}: ${x.error}`)))); }
    };
    out.append(h("div", { class: "card" }, h("h3", {}, "Rooming list"), h("p", { class: "muted" }, "Header row, then one guest per line. Columns: guest_name (required), room_type, check_in, check_out, adults, children, email, phone, notes, prefs. Dates default to the group's stay. One bad row rejects the whole list."),
      area, h("p", {}, file), h("label", { class: "check", for: "reimport" }, upd, h("span", {}, "Update guests already on the list (matched by name and dates) instead of adding them again")), h("p", {}, h("button", { class: "btn alt sm", type: "button", onclick: go(true) }, "Check the list"), " ", h("button", { class: "btn sm", type: "button", onclick: go(false) }, "Import guests")), msg));
  }
  out.append(h("div", { class: "card" }, h("h3", {}, `Guests (${d.members.length})`), d.members.length ? h("table", {}, h("thead", {}, h("tr", {}, ["Code", "Guest", "Type", "Stay", "Room", "Status", ""].map((x) => h("th", {}, x)))),
    h("tbody", {}, d.members.map((m) => h("tr", {}, h("td", {}, m.code), h("td", {}, m.guest), h("td", {}, m.room_type), h("td", {}, `${m.check_in} → ${m.check_out}`), h("td", {}, m.room ?? "—"), h("td", {}, m.status.replace("_", " ")), h("td", {}, h("button", { class: "btn sm alt", type: "button", onclick: () => c.openStay(m.id) }, "Open")))))) : h("p", { class: "muted" }, "No guests yet. Import a rooming list above.")));
  return out;
}
void confirmDialog;

function routingCard(c, d, g, can, run) {
  const boxes = d.routes.map((r) => h("label", { class: "check" }, h("input", { type: "checkbox", name: `route_${r.dept}`, checked: r.to_master, disabled: !can }), h("span", {}, `${r.dept.replace(/_/g, " ")}: charge to the master bill`)));
  const save = h("button", { class: "btn sm", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}/routes`, "PUT", { routes: d.routes.map((r, i) => ({ dept: r.dept, to_master: boxes[i].querySelector("input").checked })) }), "Routing saved") }, "Save routing");
  return h("div", { class: "card" }, h("h3", {}, "What goes on the master bill"), h("p", { class: "muted" }, "Tick the departments whose charges for group guests are posted to the group's master bill. Everything else stays on the guest's own bill. Applies to charges posted from now on."), h("div", { class: "checks" }, boxes), can ? h("p", {}, save) : null);
}

function depositCard(c, d, g, can, run) {
  const dep = d.deposits;
  const edit = run(async () => {
    const v = await formDialog({ title: "Deposit schedule", wide: true, submit: "Save schedule", intro: "One instalment per line: due date, amount, label. Payments taken on the master bill settle the earliest instalments first.",
      fields: [{ name: "lines", label: "Instalments", area: true, value: dep.instalments.map((x) => `${x.due_date}, ${c.major(x.amount)}, ${x.label}`).join("\n"), placeholder: "2030-02-01, 500.00, Booking deposit" },
        { name: "remind", label: "Remind the contact this many days before each due date", type: "number", min: 0, max: 60, value: dep.remind_days, half: true }, { name: "grace", label: "Grace days before releasing rooms", type: "number", min: 0, max: 60, value: dep.release_grace_days, half: true },
        { name: "auto", label: "Release rooms not yet assigned to guests when an instalment stays unpaid", check: true, value: dep.auto_release_unpaid }] });
    if (!v) throw new Error("Cancelled");
    const schedule = v.lines.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const [due, amt, ...label] = l.split(",").map((x) => x.trim()); return { due_date: due, amount: c.toMinor(amt), label: label.join(", ") }; });
    return c.api(`/api/groups/${g.id}/deposits`, "PUT", { schedule, remind_days: +v.remind, release_grace_days: +v.grace, auto_release_unpaid: v.auto });
  }, "Schedule saved");
  return h("div", { class: "card" }, h("h3", {}, "Deposit schedule"),
    dep.instalments.length ? h("table", {}, h("thead", {}, h("tr", {}, ["#", "Due", "For", "Amount", "Paid", "State"].map((x) => h("th", {}, x)))),
      h("tbody", {}, dep.instalments.map((x) => h("tr", {}, h("td", {}, x.seq), h("td", {}, x.due_date), h("td", {}, x.label), h("td", {}, c.money(x.amount)), h("td", {}, c.money(x.paid)), h("td", {}, h("span", { class: "pill " + ({ paid: "ok", overdue: "bad", upcoming: "warn" }[x.state]) }, x.state)))))) : h("p", { class: "muted" }, "No deposit schedule yet."),
    dep.auto_release_unpaid ? h("p", { class: "muted" }, `Unpicked rooms are released ${dep.release_grace_days} day(s) after an instalment is missed.`) : null,
    can ? h("p", {}, h("button", { class: "btn alt sm", type: "button", onclick: edit }, dep.instalments.length ? "Change the schedule" : "Set a schedule")) : null);
}

function attritionCard(c, d, g, can, run) {
  const a = d.attrition;
  const set = run(async () => {
    const v = await formDialog({ title: "Attrition clause", submit: "Save", intro: "The group may use fewer room nights than it booked, up to the allowed share, without charge. After the cut-off, room nights short of that are charged at a share of the block rate.",
      fields: [{ name: "allowed", label: "Allowed shortfall (%). Leave empty for no attrition clause", type: "number", step: "any", min: 0, max: 100, value: a.clause ? a.allowed_shortfall_bp / 100 : "" }, { name: "charge", label: "Charge for the shortfall (% of the block rate)", type: "number", step: "any", min: 0, max: 100, value: a.clause ? a.charge_bp / 100 : 100 }] });
    if (!v) throw new Error("Cancelled");
    return c.api(`/api/groups/${g.id}/attrition`, "PUT", { attrition_bp: v.allowed === "" ? null : Math.round(+v.allowed * 100), attrition_charge_bp: Math.round(+v.charge * 100) });
  }, "Saved");
  return h("div", { class: "card" }, h("h3", {}, "Attrition"),
    a.clause ? [h("p", { class: "muted" }, `Allowed shortfall ${a.allowed_shortfall_bp / 100}%, charged at ${a.charge_bp / 100}% of the block rate. Assessed after ${a.assess_on}${a.assessable ? "" : " (not yet)"}.`),
      h("table", {}, h("thead", {}, h("tr", {}, ["Room type", "Contracted nights", "Used", "Allowed short", "Charged short", "Charge"].map((x) => h("th", {}, x)))), h("tbody", {}, a.lines.map((l) => h("tr", {}, h("td", {}, l.room_type), h("td", {}, l.contracted), h("td", {}, l.realised), h("td", {}, l.allowed_shortfall), h("td", {}, l.chargeable_shortfall), h("td", {}, c.money(l.charge)))))),
      h("p", {}, a.posted_at ? `Charge of ${c.money(a.charge)} posted to the master bill.` : `Charge if assessed now: ${c.money(a.charge)}`)] : h("p", { class: "muted" }, "No attrition clause: the group is not charged for rooms it does not use."),
    can ? h("p", {}, !a.posted_at ? h("button", { class: "btn alt sm", type: "button", onclick: set }, a.clause ? "Change the clause" : "Add a clause") : null, " ",
      a.clause && a.assessable && !a.posted_at && a.charge > 0 && c.can("folio.reverse") ? h("button", { class: "btn sm", type: "button", onclick: run(() => c.api(`/api/groups/${g.id}/attrition/post`, "POST"), (r) => `Posted ${c.money(r.charge)} to the master bill`) }, "Post the charge to the master bill") : null, " ",
      h("button", { class: "btn alt sm", type: "button", onclick: run(async () => { const v = await formDialog({ title: "Contract terms", wide: true, submit: "Save", intro: "Your own wording for cancellation and other conditions. It is printed on the quote and contract. Have it reviewed by a lawyer.", fields: [{ name: "terms", label: "Terms", area: true, value: g.contract_terms ?? "" }] }); if (!v) throw new Error("Cancelled"); return c.api(`/api/groups/${g.id}`, "PATCH", { contract_terms: v.terms }); }, "Terms saved") }, "Edit contract terms")) : null);
}
