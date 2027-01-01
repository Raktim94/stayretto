// Staff UI. Builds DOM with textContent only (no innerHTML), so guest names and notes can never inject markup.
import { checkInFlow, checkOutFlow } from "/flows.js";
import { h, icon, formDialog, askDialog, confirmDialog, noticeDialog, enhanceTable, palette, sheet } from "/ui.js";
import { dashboardView } from "/dashboard-view.js";
import { tapeView } from "/tape-view.js";
import { groupsView } from "/groups-view.js";
const $app = document.getElementById("app");
// display preferences live in this browser only: density (comfortable | compact) and large text with 44 px touch targets
const getDisplay = () => { try { return { density: "comfortable", large: false, ...JSON.parse(localStorage.getItem("hotel_display") ?? "{}") }; } catch { return { density: "comfortable", large: false }; } };
const applyDisplay = () => { const d = getDisplay(); document.documentElement.classList.toggle("dense", d.density === "compact"); document.documentElement.classList.toggle("large", !!d.large); };
applyDisplay();
let me = null, info = {}, tab = sessionStorage.getItem("tab") ?? "home", sub = {};
const TABS = [["home", "Dashboard", "home", "Front office"], ["desk", "Front desk", "desk", "Front office"], ["calendar", "Calendar", "calendar", "Front office"], ["groups", "Groups", "users", "Front office"], ["guests", "Guests", "users", "Front office"],
  ["rooms", "Rooms", "rooms", "Operations"], ["restaurant", "Restaurant", "restaurant", "Operations"], ["accounts", "Accounts", "wallet", "Back office"], ["staff", "Staff & payroll", "staff", "Back office"],
  ["reports", "Reports", "chart", "Back office"], ["channels", "Channels & messages", "plug", "Back office"], ["setup", "Setup", "gear", "Back office"]];
const ROLE_TABS = {
  owner: TABS.map((t) => t[0]), manager: TABS.map((t) => t[0]), front_desk: ["home", "desk", "calendar", "groups", "guests", "rooms", "accounts"], housekeeping: ["home", "rooms"], restaurant: ["home", "restaurant"], accountant: ["home", "reports", "accounts", "staff"],
};
const STAY = Symbol("stay");

async function api(path, method = "GET", body) {
  const res = await fetch(path, { method, headers: { ...(method !== "GET" && { "x-hotel-csrf": "1" }), ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (res.status === 202 && data?.code === "approval_required") toast("Sent for approval: " + data.error); // not done yet; a manager has to approve it
  if (!res.ok) {
    if (res.status === 401 && me && data?.code === "unauthorized") { me = null; render(); }
    throw Object.assign(new Error(data?.error ?? `Request failed (${res.status})`), { code: data?.code, errors: data?.errors });
  }
  return data;
}
function toast(msg, err = false) {
  let box = document.getElementById("toasts");
  if (!box) { box = h("div", { id: "toasts", class: "toasts" }); document.body.append(box); }
  const t = h("div", { class: "toast" + (err ? " err" : ""), role: err ? "alert" : "status" }, msg);
  box.append(t); setTimeout(() => t.remove(), err ? 7000 : 3500);
}
const act = (fn, ok) => async (e) => {
  e?.preventDefault?.();
  try { const r = await fn(e); if (ok) toast(typeof ok === "function" ? ok(r) : ok); if (r !== STAY) await render(); } catch (err) { if (err.message !== "Cancelled") toast(err.message, true); }
};
const digits = () => info.currency_digits ?? 2;
const money = (n) => { try { return new Intl.NumberFormat(undefined, { style: "currency", currency: info.currency || "USD" }).format((n ?? 0) / 10 ** digits()); } catch { return String((n ?? 0) / 10 ** digits()); } };
const toMinor = (s) => { const n = Math.round(parseFloat(s) * 10 ** digits()); if (!Number.isFinite(n)) throw new Error("Enter a valid amount"); return n; };
const major = (n) => (n / 10 ** digits()).toFixed(digits());
const today = () => info.business_date;
const addD = (s, n) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const ask = (q, def = "") => askDialog(q, def);
const yes = (q, opts) => confirmDialog(q, opts);
const optText = async (title, label = "Note (optional)") => (await formDialog({ title, fields: [{ name: "v", label }], submit: "OK" }))?.v ?? "";
async function upgradeDialog(r) {
  const offers = await api(`/api/reservations/${r.id}/upgrade-offers`);
  if (!offers.length) { toast("No higher room type is free for the rest of this stay", true); throw new Error("Cancelled"); }
  const inHouse = r.status === "checked_in";
  const rooms = inHouse ? (await api("/api/rooms")).filter((x) => !x.occupant && x.hk_status !== "dirty") : [];
  const v = await formDialog({ title: `Upgrade ${r.guest_name}`, intro: `Now ${r.room_type}, ${money(r.rate_per_night)} a night.`, submit: "Upgrade",
    fields: [{ name: "room_type_id", label: "Upgrade to", required: true, options: offers.map((o) => [o.room_type_id, `${o.name} · ${money(o.new_rate)} a night (${o.difference_per_night >= 0 ? "+" : ""}${money(o.difference_per_night)}, ${money(o.total_difference)} for ${o.nights} night${o.nights === 1 ? "" : "s"})`]) },
      { name: "mode", label: "Charge", options: [["paid", "Charge the new rate"], ["complimentary", "Complimentary (keep the current rate; manager)"]] },
      { name: "reason", label: "Reason (needed for complimentary)" },
      ...(inHouse ? [{ name: "room_id", label: "Move to room", required: true, options: rooms.map((x) => [x.id, `${x.number} · ${x.room_type}`]) }] : [])] });
  if (!v) throw new Error("Cancelled");
  const res = await api(`/api/reservations/${r.id}/upgrade`, "POST", { room_type_id: +v.room_type_id, mode: v.mode, reason: v.reason, room_id: v.room_id ? +v.room_id : undefined });
  toast(`${r.guest_name} upgraded to ${res.room_type}`);
}
async function changeDates(r) {
  const inHouse = r.status === "checked_in";
  const v = await formDialog({ title: inHouse ? `Extend or shorten ${r.code}` : `Change dates for ${r.code}`, intro: inHouse ? "Arrival cannot change after check-in." : "Rates for new nights follow the rate plan. Availability and restrictions are checked.",
    fields: [{ name: "check_in", label: "Check-in", type: "date", value: r.check_in, required: true, readonly: inHouse }, { name: "check_out", label: "Check-out", type: "date", value: r.check_out, required: true }], submit: "Save dates",
    validate: (x) => (x.check_out <= x.check_in ? "Check-out must be after check-in" : null) });
  if (!v) return;
  try { await api(`/api/reservations/${r.id}`, "PATCH", inHouse ? { check_out: v.check_out } : { check_in: v.check_in, check_out: v.check_out }); toast("Dates changed"); await render(); } catch (err) { toast(err.message, true); }
}
const link = (href, text) => h("a", { href, target: "_blank", rel: "noopener" }, text);

const field = (label, input, id) => h("div", {}, h("label", { for: id }, label), input);
let uid = 0;
function F(n, l, o = {}) {
  const id = `f${++uid}`;
  const attrs = { id, name: n, required: o.req, step: o.step, min: o.min, max: o.max, maxlength: o.maxlength, placeholder: o.ph, autocomplete: o.ac, readonly: o.ro };
  const el = o.opts ? h("select", { id, name: n, required: o.req }, o.opts.map(([v, t]) => h("option", { value: v, selected: String(v) === String(o.v ?? "") }, t)))
    : o.area ? h("textarea", { ...attrs, rows: 2 }, o.v ?? "") : h("input", { ...attrs, type: o.t ?? "text", value: o.v ?? "" });
  return field(l, el, id);
}
const rowOf = (...f) => h("div", { class: "row" }, f);
const fd = (e) => Object.fromEntries(new FormData(e.target));
function formOf(fields, submit, label = "Save", ok = "Saved") {
  return h("form", { onsubmit: act(async (e) => submit(fd(e)), ok) }, h("div", { class: "row" }, fields), h("p", {}, h("button", { class: "btn", type: "submit" }, label)));
}
const pill = (s, cls) => h("span", { class: "pill " + (cls ?? ({ checked_in: "ok", reserved: "warn", cancelled: "bad", no_show: "bad", out_of_order: "bad", occupied: "warn", dirty: "bad", clean: "ok", inspected: "ok", done: "ok", open: "warn", in_progress: "warn", urgent: "bad", high: "warn", manual: "warn", sent: "ok", failed: "bad", queued: "warn" }[s] ?? "")) }, String(s).replaceAll("_", " "));
const table = (head, rows) => enhanceTable(h("table", {}, h("thead", {}, h("tr", {}, head.map((c) => h("th", { class: c.startsWith("#") ? "num" : "" }, c.replace("#", ""))))), h("tbody", {}, rows)));
const btn = (label, fn, ok, cls = "") => h("button", { class: `btn sm ${cls}`.trim(), type: "button", onclick: act(fn, ok) }, label);
const card = (title, ...kids) => h("div", { class: "card" }, title ? h("h3", {}, title) : null, kids);
const subtabs = (key, items) => h("nav", { class: "subtabs", "aria-label": "Section" }, items.map(([id, label]) => h("button", { type: "button", "aria-current": (sub[key] ?? items[0][0]) === id ? "page" : null, onclick: () => { sub[key] = id; render(); } }, label)));
const cur = (key, items) => sub[key] ?? items[0][0];
const dl = (label, path) => link(path, label);
const range = () => { const f = sessionStorage.getItem("rf") ?? today().slice(0, 8) + "01", t = sessionStorage.getItem("rt") ?? today(); return [f, t]; };

/* ---------- sign in ---------- */
let needOtp = false;
function loginView() {
  const msg = h("p", { class: "err", role: "alert" });
  return h("div", { class: "login" }, h("h1", {}, "StayRetto"), h("p", { class: "muted" }, link("https://raktimranjit.com", "Hotel management software by Raktim Ranjit")), h("p", { class: "muted" }, "Sign in with the account your manager created."),
    h("form", { onsubmit: async (e) => {
      e.preventDefault(); msg.textContent = "";
      try { const r = await api("/api/login", "POST", fd(e)); me = r.user; needOtp = false; await render(); } catch (err) { if (err.code === "otp_required") { needOtp = true; await render(); toast(err.message); } else msg.textContent = err.message; }
    } }, F("username", "Username", { req: true, ac: "username" }), F("password", "Password", { t: "password", req: true, ac: "current-password" }),
    needOtp ? F("otp", "Authentication code", { req: true, ac: "one-time-code", maxlength: 6 }) : null, msg, h("p", {}, h("button", { class: "btn", type: "submit" }, "Sign in"))));
}
function forcePasswordView() {
  return h("div", { class: "login" }, h("h1", {}, "Choose a new password"), h("p", { class: "muted" }, "Your password was reset. Set a new one (10 characters or more) to continue."),
    h("form", { onsubmit: act(async (e) => { const d = fd(e); await api("/api/me/password", "POST", d); me.must_change_password = false; }, "Password changed") },
      F("current", "Temporary password", { t: "password", req: true }), F("password", "New password", { t: "password", req: true, min: 10, ac: "new-password" }), h("p", {}, h("button", { class: "btn", type: "submit" }, "Save and continue"))));
}

async function metasearchCard() {
  const m = await api("/api/metasearch"), url = m.token ? `${location.origin}/api/feed/metasearch?token=${m.token}` : "";
  return card("Metasearch price feed", h("p", { class: "muted" }, "A generic price-and-availability feed (JSON or XML, next 90 days). It is NOT a Google Hotel Ads feed and has not been tested against Google or any metasearch engine; those need their own formats and approval. Anyone with the link can read your prices; make a new link to cancel the old one."),
    m.token ? [h("p", {}, "JSON: ", h("code", {}, url)), h("p", {}, "XML: ", h("code", {}, url + "&format=xml"))] : h("p", { class: "muted" }, "The feed is off."),
    h("p", {}, btn(m.token ? "Make a new link" : "Turn on", async () => { await api("/api/metasearch/token", "POST"); }, "Feed link ready", "alt"), " ", m.token ? btn("Turn off", async () => { await api("/api/metasearch/token", "DELETE"); }, "Feed turned off", "alt") : null));
}

async function channexCard() {
  const m = await api("/api/channex"), hl = m.health;
  const status = h("div", {}, h("p", { class: hl.ok ? "ok" : "muted", role: "status" }, hl.enabled ? (hl.ok ? "Connected as far as this system can tell: no failures, no open issues." : "Needs attention, see below.") : "Off."),
    h("p", { class: "muted" }, `API key on the server: ${m.status.configured ? "set" : "NOT set (environment variable CHANNEX_API_KEY)"} · Server: ${m.status.base_url}${m.status.production ? "" : " (Channex staging)"} · Last push: ${hl.last_push_at?.slice(0, 16).replace("T", " ") ?? "never"} · Last booking check: ${hl.last_pull_at?.slice(0, 16).replace("T", " ") ?? "never"}`),
    hl.last_error ? h("p", { class: "err", role: "alert" }, `Last error: ${hl.last_error}${hl.backoff_until ? ` (next try after ${hl.backoff_until.slice(11, 16)} UTC)` : ""}`) : null,
    hl.issues.length ? h("ul", {}, hl.issues.map((i) => h("li", {}, h("b", {}, i.kind), ": ", i.message, i.count > 1 ? ` (x${i.count})` : ""))) : null);
  const remote = h("datalist", { id: "cx-remote" });
  const input = (name, value, label) => h("input", { name, value: value ?? "", list: "cx-remote", "aria-label": label, placeholder: "Channex id", maxlength: 36, size: 38, autocomplete: "off" });
  const form = h("form", { onsubmit: act(async (e) => {
    const d = fd(e);
    await api("/api/channex", "PUT", { property_id: d.property_id.trim(), enabled: d.enabled === "1",
      rooms: m.rooms.map((r) => ({ room_type_id: r.room_type_id, remote_id: (d[`room_${r.room_type_id}`] ?? "").trim() })),
      rates: m.rates.map((r) => ({ room_type_id: r.room_type_id, rate_plan_id: r.rate_plan_id, remote_id: (d[`rate_${r.room_type_id}_${r.rate_plan_id}`] ?? "").trim() })) });
  }, "Saved. Everything will be sent again.") },
    rowOf(F("property_id", "Channex property id", { v: m.property_id ?? "", maxlength: 36 }), F("enabled", "Channex link", { opts: [["0", "Off"], ["1", "On"]], v: m.enabled ? "1" : "0" })),
    h("h4", {}, "Room types"), table(["Our room type", "Channex room type id"], m.rooms.map((r) => h("tr", {}, h("td", {}, r.name), h("td", {}, input(`room_${r.room_type_id}`, r.remote_id, `Channex id for ${r.name}`))))),
    h("h4", {}, "Rate plans (only mapped ones are sent)"), table(["Our room type", "Our rate", "Channex rate plan id"], m.rates.map((r) => h("tr", {}, h("td", {}, r.room_type), h("td", {}, r.plan), h("td", {}, input(`rate_${r.room_type_id}_${r.rate_plan_id}`, r.remote_id, `Channex rate plan id for ${r.room_type} ${r.plan}`))))), remote,
    h("p", {}, h("button", { class: "btn", type: "submit" }, "Save mapping")));
  return card("Channex channel manager", h("p", { class: "muted" }, "Channex is an aggregator that connects to Booking.com, Airbnb, Expedia and others. This link sends rates, restrictions and availability, and reads bookings, changes and cancellations. ", h("b", {}, "It was written from Channex's documentation and has never been run against Channex."), " Test it on Channex staging before trusting it with real rooms. The API key is set on the server, never here."),
    status, form,
    h("p", {}, btn("Load our ids from Channex", async () => { const r = await api("/api/channex/remote"); remote.replaceChildren(...[...r.room_types, ...r.rate_plans].map((x) => h("option", { value: x.id }, x.title ?? ""))); }, "Loaded: pick from the lists in the boxes above"), " ",
      btn("Check bookings and send changes now", async () => { const r = await api("/api/channex/sync", "POST", {}); toast(`Bookings: ${r.pull.skipped ?? r.pull.error ?? `${r.pull.imported} imported`} · Updates: ${r.push.skipped ?? r.push.error ?? `${r.push.values} sent`}`); }, null, "alt"), " ",
      btn("Send everything again", async () => { await api("/api/channex/sync", "POST", { resend_all: true }); }, "Sending everything again", "alt")));
}

/* ---------- front desk ---------- */
async function deskView() {
  const [listPage, rooms, types, plans, shift, accts] = await Promise.all([api(`/api/reservations?per=25&page=${sub.rpage ?? 1}${sub.q ? `&q=${encodeURIComponent(sub.q)}` : ""}${sub.rstatus ? `&status=${sub.rstatus}` : ""}`), api("/api/rooms"), api("/api/room-types"), api("/api/rate-plans"), api("/api/shift"), api("/api/accounts").catch(() => [])]);
  const out = h("div", {}, h("h2", {}, "Front desk"));
  const quick = h("form", { onsubmit: act(async (e) => {
    const d = fd(e);
    const body = { room_type_id: +d.room_type_id, guest_name: d.guest_name, phone: d.phone, email: d.email, nationality: d.nationality, state: d.state, check_in: d.check_in, check_out: d.check_out, adults: +d.adults, children: +d.children, rate_plan_id: d.rate_plan_id ? +d.rate_plan_id : null, account_id: d.account_id ? +d.account_id : null, ...(d.rate ? { rate_per_night: toMinor(d.rate) } : {}) };
    if (d.override) body.override_restrictions = true;
    const r = await api("/api/reservations", "POST", body);
    if (d.deposit) await api(`/api/folios/${r.folio_id}/payments`, "POST", { method: d.method, amount: toMinor(d.deposit) });
    return r;
  }, (r) => `Booked ${r.code}`) },
    rowOf(F("guest_name", "Guest name", { req: true }), F("phone", "Phone (with country code)", { t: "tel" }), F("email", "Email", { t: "email" })),
    rowOf(F("check_in", "Check-in", { t: "date", v: today(), min: today(), req: true }), F("check_out", "Check-out", { t: "date", v: addD(today(), 1), req: true }), F("room_type_id", "Room type", { opts: types.map((t) => [t.id, `${t.name} (${money(t.base_rate)})`]) }), F("adults", "Adults", { t: "number", v: 1, min: 1 }), F("children", "Children", { t: "number", v: 0, min: 0 })),
    rowOf(F("rate_plan_id", "Rate plan", { opts: [["", "Standard rate"], ...plans.map((p) => [p.id, `${p.code}: ${p.name}`])] }), F("rate", "Fixed rate per night (optional)", { t: "number", step: "any", min: 0 }), F("account_id", "Company / agent", { opts: [["", "None"], ...accts.map((a) => [a.id, a.name])] }), F("state", "Guest's state/region (tax place of supply)"), F("nationality", "Nationality")),
    rowOf(F("deposit", "Advance payment", { t: "number", step: "any", min: 0 }), F("method", "Paid by", { opts: [["cash", "Cash"], ["card", "Card"], ["upi", "UPI / wallet"], ["bank", "Bank transfer"]] }), ["owner", "manager"].includes(me.role) ? h("div", {}, h("label", { class: "check" }, h("input", { type: "checkbox", name: "override" }), h("span", {}, "Override rate restrictions"))) : null),
    h("p", {}, h("button", { class: "btn", type: "submit" }, "Create reservation")));
  const shiftCard = card("Cashier shift", shift.shift
    ? [h("p", {}, `Open since ${shift.shift.opened_at.slice(11, 16)} with ${money(shift.shift.opening_cash)}. Taken so far: ${shift.payments_so_far.map((p) => `${p.method} ${money(p.total)}`).join(", ") || "nothing"}.`),
      formOf([F("counted_cash", "Cash counted in drawer", { t: "number", step: "any", req: true }), F("notes", "Notes")], async (d) => { const r = await api("/api/shift/close", "POST", { counted_cash: toMinor(d.counted_cash), notes: d.notes }); toast(`Expected ${money(r.expected_cash)}, variance ${money(r.variance)}`); }, "Close shift")]
    : [h("p", { class: "muted" }, "Open a shift to record the cash in your drawer; closing it shows expected cash against counted."), formOf([F("opening_cash", "Opening cash", { t: "number", step: "any", v: 0 })], (d) => api("/api/shift/open", "POST", { opening_cash: toMinor(d.opening_cash) }), "Open shift", "Shift opened")]);
  const chk = await api("/api/night-audit/checklist").catch(() => null);
  const auditCard = card(`Business date: ${today()}`, h("p", { class: "muted" }, "Night audit posts tonight's room charge to every in-house folio and moves the business date forward."),
    chk ? (chk.items.length ? h("ul", { class: "alerts" }, chk.items.map((i) => h("li", { class: i.level === "block" ? "bad" : "warn" }, h("span", {}, (i.level === "block" ? "Must fix: " : "Check: ") + i.text)))) : h("p", { class: "ok-line" }, "Ready: nothing is holding the audit.")) : null,
    chk?.auto?.enabled ? h("p", { class: "muted" }, `Runs by itself at ${chk.auto.time} (${chk.auto.timezone}).${chk.auto.last_error ? " Waiting: " + chk.auto.last_error : ""}`) : null,
    h("p", {}, btn("Run night audit", async () => { if (!await yes("Run night audit for " + today() + "?" + (chk?.items?.length ? "\n\nThere are open items listed above." : ""))) throw new Error("Cancelled"); const r = await api("/api/night-audit", "POST"); toast(`Closed ${r.closed}: ${r.rooms_posted} rooms posted; ${r.reservations_pending_arrival} still awaiting arrival; ${r.pre_arrival_messages_queued} pre-arrival messages queued.`); }),
      " ", link("/api/documents/audit-pack", "Audit pack (print)"),
      me.role === "owner" ? [" ", btn("Reopen last audit", async () => { const reason = await ask("Why is the last audit being reopened? (kept in the audit log)"); if (!reason) throw new Error("Cancelled"); const r = await api("/api/night-audit/reopen", "POST", { reason }); toast(`Reopened ${r.reopened}; ${r.reversed_lines} room charges reversed.`); }, null, "alt")] : null));
  const appr = await api("/api/approvals").catch(() => []);
  const approvalCard = appr.length ? card("Waiting for approval", table(["Request", "From", "When", ""], appr.map((a) => h("tr", {}, h("td", {}, a.summary), h("td", {}, a.mine ? "you" : a.requested_by_name), h("td", {}, a.requested_at.slice(0, 16).replace("T", " ")),
    h("td", { class: "actions" }, a.can_decide ? [btn("Approve", () => api(`/api/approvals/${a.id}/approve`, "POST", {}), "Approved and done"), " ", btn("Reject", async () => { const note = await ask("Why are you rejecting this?"); await api(`/api/approvals/${a.id}/reject`, "POST", { note }); }, "Rejected", "alt")] : a.mine ? btn("Cancel request", () => api(`/api/approvals/${a.id}/cancel`, "POST"), "Cancelled", "alt") : null))))) : null;
  out.append(h("div", { class: "grid" }, card("New reservation", quick), h("div", {}, auditCard, h("div", { class: "gap" }), approvalCard, approvalCard ? h("div", { class: "gap" }) : null, shiftCard)));
  out.append(h("h3", {}, "Reservations"), h("form", { class: "searchbar", onsubmit: (e) => { e.preventDefault(); sub.q = fd(e).q; sub.rstatus = fd(e).rstatus; sub.rpage = 1; render(); } }, h("input", { name: "q", value: sub.q ?? "", placeholder: "Search by guest name or code", "aria-label": "Search reservations", style: { flex: "1 1 14rem", minWidth: "10rem" } }), h("select", { name: "rstatus", "aria-label": "Filter by status", style: { flex: "0 0 12rem", width: "12rem" } }, [["", "All statuses"], ["reserved", "Reserved"], ["checked_in", "In house"], ["checked_out", "Checked out"], ["cancelled", "Cancelled"], ["no_show", "No-show"]].map(([v, t]) => h("option", { value: v, selected: (sub.rstatus ?? "") === v }, t))), h("button", { class: "btn alt sm", type: "submit" }, "Search")));
  const vacant = rooms.filter((r) => r.state === "vacant" && r.hk_status !== "dirty");
  const list = listPage.items;
  out.append(h("p", { class: "muted pager", role: "status" }, listPage.total ? `Showing ${(listPage.page - 1) * listPage.per + 1}-${(listPage.page - 1) * listPage.per + list.length} of ${listPage.total}` : "No reservations match.", " ",
    listPage.page > 1 ? btn("Previous", async () => { sub.rpage = listPage.page - 1; }, null, "alt") : null, " ", listPage.page < listPage.pages ? btn("Next", async () => { sub.rpage = listPage.page + 1; }, null, "alt") : null));
  out.append(table(["Code", "Guest", "Stay", "Type", "Room", "Status", "#Rate", ""], list.map((r) => h("tr", {},
    h("td", {}, r.code, r.booking_ref ? h("small", { class: "muted", title: "Rooms booked together" }, ` · ${r.booking_ref}`) : null), h("td", {}, r.guest_name), h("td", {}, `${r.check_in} → ${r.check_out}`), h("td", {}, r.room_type), h("td", {}, r.room_number ?? "—"), h("td", {}, pill(r.status)), h("td", { class: "num" }, money(r.rate_per_night)),
    h("td", { class: "right actions" },
      r.status === "reserved" && r.check_in <= today() ? deskCheckIn(r, vacant) : null,
      ["reserved", "checked_in"].includes(r.status) ? btn("Change", () => changeDates(r), null, "alt") : null,
      ["reserved", "checked_in"].includes(r.status) ? btn("Upgrade", () => upgradeDialog(r), null, "alt") : null,
      r.status === "checked_in" ? btn("Move", async () => { const v = await formDialog({ title: `Move ${r.guest_name} to another room`, intro: `Now in room ${r.room_number}. The old room becomes dirty.`, fields: [{ name: "room_id", label: "New room", required: true, options: vacant.map((x) => [x.id, `${x.number} · ${x.room_type}`]) }, { name: "reason", label: "Reason", required: true, placeholder: "Noise, AC fault, upgrade..." }], submit: "Move guest" }); if (!v) throw new Error("Cancelled"); await api(`/api/reservations/${r.id}/move`, "POST", { room_id: +v.room_id, reason: v.reason }); }, "Guest moved", "alt") : null,
      r.status === "reserved" && r.check_in <= today() ? btn("No-show", async () => { const v = await formDialog({ title: `Mark ${r.guest_name} as no-show`, intro: "The room is released for sale.", fields: [{ name: "fee", label: "No-show fee (0 for none)", type: "number", step: "any", min: 0, value: "0" }], submit: "Mark no-show", danger: true }); if (!v) throw new Error("Cancelled"); await api(`/api/reservations/${r.id}/no-show`, "POST", { fee: toMinor(v.fee), reason: "no-show" }); }, "Marked as no-show", "alt") : null,
      r.status === "reserved" && r.booking_ref ? btn("Cancel all rooms", async () => { const v = await formDialog({ title: `Cancel every room of booking ${r.booking_ref}`, intro: "Each room is charged by its own cancellation terms. To cancel one room only, use Cancel on that room.", fields: [{ name: "reason", label: "Reason", required: true }], submit: "Cancel all rooms", danger: true }); if (!v) throw new Error("Cancelled"); await api(`/api/bookings/${r.booking_ref}/cancel`, "POST", { reason: v.reason }); }, "Booking cancelled", "danger") : null,
      r.status === "reserved" ? btn("Cancel", async () => { const v = await formDialog({ title: `Cancel booking ${r.code}`, intro: `${r.guest_name}, ${r.check_in} to ${r.check_out}. The room goes back on sale.`, fields: [{ name: "reason", label: "Reason", required: true }, { name: "fee", label: "Cancellation fee (0 for none)", type: "number", step: "any", min: 0, value: "0" }], submit: "Cancel booking", danger: true }); if (!v) throw new Error("Cancelled"); const res = await api(`/api/reservations/${r.id}/cancel`, "POST", { reason: v.reason, fee: toMinor(v.fee) }); if (res.refund_due) toast("Refund due: " + money(res.refund_due)); }, "Cancelled", "danger") : null,
      ["checked_in", "checked_out", "reserved"].includes(r.status) ? btn("Folio", async () => { await folioDialog(await api(`/api/reservations/${r.id}`)); return STAY; }, null, "alt") : null,
      link(`/api/documents/registration/${r.id}`, "Reg. card"))))));
  return out;
}
function deskCheckIn(r, vacant) {
  const s = h("select", { "aria-label": `Room for ${r.code}` }, vacant.filter((v) => v.room_type === r.room_type).map((v) => h("option", { value: v.id }, v.number)));
  return h("span", {}, s, " ", btn("Check in", () => checkInFlow(ctx, r.id, { roomId: +s.value || null }), "Checked in"));
}
async function folioDialog(res) {
  const main = $app.querySelector("main"); main.replaceChildren(await folioView(res)); window.scrollTo(0, 0);
}
async function folioView(res) {
  const f = await api(`/api/folios/${res.folios[0].id}`);
  const reload = async () => { await folioDialog(res); return STAY; };
  const wrap = h("div", {}, h("button", { class: "btn alt sm", type: "button", onclick: () => render() }, "← Back"), h("h2", {}, `Folio · ${res.code} · ${res.guest_name}${res.room_number ? " · room " + res.room_number : ""}`),
    h("p", {}, f.status === "closed" ? pill("closed · " + (f.invoice_no ?? "no charges"), "ok") : pill("open", "warn"), "  Balance due: ", h("b", {}, money(f.balance)), "  ", link(`/api/documents/invoice/${f.id}`, f.invoice_no ? "Print invoice" : "Print statement"),
      f.invoice_no ? [" · ", link(`/api/documents/receipt/${f.id}`, "Receipt")] : null));
  wrap.append(table(["Date", "Description", "#Amount", "#Tax", ""], f.lines.map((l) => h("tr", {}, h("td", {}, l.business_date), h("td", {}, l.description), h("td", { class: "num" }, (l.kind === "payment" ? money(-l.amount) : money(l.amount))), h("td", { class: "num" }, l.tax ? money(l.tax) : ""),
    h("td", {}, f.status === "open" && !l.reverses_id && !f.lines.some((x) => x.reverses_id === l.id) && ["owner", "manager"].includes(me.role) ? btn("Reverse", async () => { await api(`/api/folio-lines/${l.id}/reverse`, "POST", { reason: await ask("Reason for reversing this line?") }); return reload(); }, null, "alt") : null)))));
  if (f.tax_components.length) wrap.append(h("p", { class: "muted" }, "Tax: " + f.tax_components.map((c) => `${c.name} ${c.rate_bp / 100}% = ${money(c.tax)}`).join(" · ")));
  if (f.status === "open") {
    const deptOpts = [["minibar", "Minibar"], ["laundry", "Laundry"], ["transport", "Transport"], ["early_checkin", "Early check-in"], ["late_checkout", "Late check-out"], ["other", "Other"]];
    wrap.append(h("div", { class: "grid" },
      card("Add charge", formOf([F("dept", "Department", { opts: deptOpts }), F("description", "Description", { req: true }), F("qty", "Qty", { t: "number", v: 1, min: 1 }), F("amount", "Unit price", { t: "number", step: "any", min: 0, req: true })], async (d) => { await api(`/api/folios/${f.id}/charges`, "POST", { dept: d.dept, description: d.description, unit_amount: toMinor(d.amount), qty: +d.qty }); return reload(); }, "Post charge", null)),
      card("Take payment", formOf([F("method", "Method", { opts: [["cash", "Cash"], ["card", "Card"], ["upi", "UPI / wallet"], ["bank", "Bank transfer"], ["refund", "Refund (enter negative)"]] }), F("amount", "Amount", { t: "number", step: "any", v: f.balance > 0 ? major(f.balance) : "", req: true })], async (d) => { await api(`/api/folios/${f.id}/payments`, "POST", { method: d.method, amount: toMinor(d.amount) }); return reload(); }, "Record payment", null),
        h("p", {}, res.status === "checked_in" ? btn("Check out guest", async () => { await checkOutFlow(ctx, res.id); }, "Checked out", "alt") : btn("Close folio and issue invoice", async () => { await api(`/api/folios/${f.id}/close`, "POST"); return reload(); }, null, "alt"),
          f.balance > 0 && res.account_id ? [" ", btn("Bill to company account", async () => { const r = await api(`/api/folios/${f.id}/direct-bill`, "POST"); toast(`Billed ${money(r.amount)}; due ${r.due_on}`); return reload(); }, null, "alt")] : null)),
      card("Discount", formOf([F("amount", "Discount amount (before tax)", { t: "number", step: "any", min: 0, req: true }), F("reason", "Reason", { req: true })], async (d) => { await api(`/api/folios/${f.id}/discount`, "POST", { amount: toMinor(d.amount), reason: d.reason, description: "Discount" }); return reload(); }, "Apply discount", null))));
  } else {
    wrap.append(card("Credit note", h("p", { class: "muted" }, "An invoiced folio cannot be edited. Issue a credit note to correct it."), ["owner", "manager"].includes(me.role)
      ? formOf([F("amount", "Amount before tax", { t: "number", step: "any", min: 0, req: true }), F("description", "Description", { v: "Adjustment" }), F("reason", "Reason", { req: true })], async (d) => { const r = await api(`/api/folios/${f.id}/credit-notes`, "POST", { amount: toMinor(d.amount), description: d.description, reason: d.reason }); toast(`Credit note ${r.number} for ${money(r.total)}`); window.open(`/api/documents/credit-note/${r.id}`, "_blank", "noopener"); return reload(); }, "Issue credit note", null) : h("p", {}, "Ask a manager.")));
  }
  {
    const [pay, reqs] = await Promise.all([api("/api/payments/config").catch(() => ({ configured: false })), api(`/api/folios/${f.id}/payment-requests`).catch(() => [])]);
    if ((pay.configured && f.status === "open") || reqs.length) {
      const linkBtn = pay.configured && f.status === "open" ? btn("Create a card payment link", async () => {
        const v = await formDialog({ title: "Card payment link", intro: "The guest pays on Stripe's own page; card details never reach this system. The payment appears on the bill automatically.", submit: "Create link",
          fields: [{ name: "amount", label: "Amount", type: "number", step: "any", min: 0, required: true, value: f.balance > 0 ? major(f.balance) : "" }, { name: "description", label: "What the guest sees", required: true, value: `Stay ${res.code}` }] });
        if (!v) throw new Error("Cancelled");
        const r = await api(`/api/folios/${f.id}/stripe-link`, "POST", { amount: toMinor(v.amount), description: v.description });
        await noticeDialog("Payment link created", "Send this link to the guest. It works once.", r.url); return reload();
      }, null, "alt") : null;
      wrap.append(card("Card payment links", reqs.length ? table(["Created", "#Amount", "Status", "#Refunded", "Link", ""], reqs.map((q) => h("tr", {}, h("td", {}, q.created_at.slice(0, 16).replace("T", " ")), h("td", { class: "num" }, money(q.amount)), h("td", {}, pill(q.status === "paid" ? "paid" : q.status, q.status === "paid" ? "ok" : undefined)), h("td", { class: "num" }, q.refunded ? money(q.refunded) : ""),
        h("td", {}, q.status === "pending" && q.link ? h("a", { href: q.link, target: "_blank", rel: "noopener" }, "Open") : ""),
        h("td", {}, q.status === "paid" && f.status === "open" && can(me, "folio.reverse") && q.refunded < q.amount ? btn("Refund", async () => { const a = await ask(`Refund how much? (up to ${money(q.amount - q.refunded)}, back to the guest's card)`, major(q.amount - q.refunded)); await api(`/api/payment-requests/${q.id}/refund`, "POST", { amount: toMinor(a) }); return reload(); }, "Refund sent", "alt") : null)))) : h("p", { class: "muted" }, "No payment links yet."), linkBtn ? h("p", {}, linkBtn) : null));
    }
  }
  if (res.id) {
    const comp = await api(`/api/reservations/${res.id}/companions`);
    const open_ = ["reserved", "checked_in"].includes(res.status);
    const cf = open_ ? h("form", { onsubmit: act(async (e) => { const d = fd(e); await api(`/api/reservations/${res.id}/companions`, "POST", { name: d.name, relation: d.relation, age: d.age, nationality: d.nationality, id_number: d.id_number }); return reload(); }, "Added") },
      h("div", { class: "row" }, F("name", "Name", { req: true }), F("relation", "Relation", { ph: "spouse, child ..." }), F("age", "Age", { t: "number", min: 0, max: 120 }), F("nationality", "Nationality"), F("id_number", "ID number")), h("p", {}, h("button", { class: "btn sm", type: "submit" }, "Add companion"))) : null;
    if (comp.length || open_) wrap.append(card("Accompanying guests", comp.length ? table(["Name", "Relation", "#Age", "Nationality", "ID", ""], comp.map((c) => h("tr", {}, h("td", {}, c.name), h("td", {}, c.relation), h("td", { class: "num" }, c.age ?? ""), h("td", {}, c.nationality), h("td", {}, c.id_number),
      h("td", {}, open_ ? btn("Remove", async () => { await api(`/api/reservations/${res.id}/companions/remove`, "POST", { companion_id: c.id }); return reload(); }, "Removed", "alt") : null)))) : h("p", { class: "muted" }, "Nobody else is recorded on this booking. They appear on the registration card."), cf));
  }
  if (res.id && ["reserved", "checked_in"].includes(res.status)) {
    const [sched, terms] = await Promise.all([api(`/api/reservations/${res.id}/schedule`), api(`/api/reservations/${res.id}/terms`)]);
    wrap.append(card("Payment schedule", sched.instalments.length ? table(["#", "Due", "For", "#Amount", "#Paid", "State"], sched.instalments.map((x) => h("tr", {}, h("td", {}, x.seq), h("td", {}, x.due_date), h("td", {}, x.label), h("td", { class: "num" }, money(x.amount)), h("td", { class: "num" }, money(x.paid)), h("td", {}, pill(x.state, { paid: "ok", overdue: "bad", upcoming: "warn" }[x.state]))))) : h("p", { class: "muted" }, "No instalments: the whole amount is paid at the hotel unless the booking's terms ask for a deposit."),
      can(me, "stays") ? h("p", {}, btn(sched.instalments.length ? "Change the schedule" : "Set a payment schedule", async () => {
        const v = await formDialog({ title: "Payment schedule", wide: true, submit: "Save schedule", intro: "One instalment per line: due date, amount, label. Payments on this booking's bills settle the earliest instalments first. The guest is reminded three days before each due date and after a missed one.",
          fields: [{ name: "lines", label: "Instalments", area: true, value: sched.instalments.map((x) => `${x.due_date}, ${major(x.amount)}, ${x.label}`).join("\n"), placeholder: `${addD(today(), 7)}, 100.00, Deposit` }] });
        if (!v) throw new Error("Cancelled");
        await api(`/api/reservations/${res.id}/schedule`, "PUT", { schedule: v.lines.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const [due, amt, ...label] = l.split(",").map((x) => x.trim()); return { due_date: due, amount: toMinor(amt), label: label.join(", ") }; }) }); return reload();
      }, "Schedule saved", "alt")) : null));
    wrap.append(card("Booking terms", h("p", {}, terms.text, h("small", { class: "muted" }, ` (${terms.source})`)),
      terms.log.length ? table(["When", "By", "Change", "Reason"], terms.log.map((l) => h("tr", {}, h("td", {}, l.at.slice(0, 16).replace("T", " ")), h("td", {}, l.by_user ?? "system"), h("td", {}, `${l.kind}: free cancellation ${l.from?.cancel_free_hours ?? "always"} → ${l.to.cancel_free_hours ?? "always"} h, deposit ${(l.from?.deposit_bp ?? 0) / 100}% → ${l.to.deposit_bp / 100}%`), h("td", {}, l.reason)))) : h("p", { class: "muted" }, "The terms are as they were when the booking was made."),
      res.status === "reserved" && can(me, "folio.reverse") ? h("p", {}, btn("Change this booking's terms", async () => {
        const t = terms.terms;
        const v = await formDialog({ title: "Change the terms promised to this guest", submit: "Change terms", danger: true, intro: "Manager only. Only this booking changes; the old terms are kept in the log below.",
          fields: [{ name: "cancel_free_hours", label: "Free cancellation until this many hours before arrival (empty = until arrival)", type: "number", min: 0, value: t.cancel_free_hours ?? "" }, { name: "deposit_bp", label: "Deposit (% of the stay)", type: "number", step: "any", min: 0, max: 100, value: t.deposit_bp / 100 },
            { name: "cancel_fee_kind", label: "Fee after the free period", options: [["none", "No fee"], ["first_night", "First night"], ["percent", "Percent of the stay"], ["fixed", "Fixed amount"]], value: t.cancel_fee_kind }, { name: "cancel_fee_value", label: "Fee value: a percentage for \"Percent of the stay\", an amount for \"Fixed amount\"", type: "number", step: "any", min: 0, value: t.cancel_fee_kind === "percent" ? t.cancel_fee_value / 100 : t.cancel_fee_kind === "fixed" ? major(t.cancel_fee_value) : 0 },
            { name: "reason", label: "Reason", required: true }] });
        if (!v) throw new Error("Cancelled");
        await api(`/api/reservations/${res.id}/terms`, "POST", { reason: v.reason, cancel_free_hours: v.cancel_free_hours === "" ? null : +v.cancel_free_hours, deposit_bp: Math.round(+v.deposit_bp * 100), cancel_fee_kind: v.cancel_fee_kind, cancel_fee_value: v.cancel_fee_kind === "percent" ? Math.round(+v.cancel_fee_value * 100) : v.cancel_fee_kind === "fixed" ? toMinor(v.cancel_fee_value) : 0 }); return reload();
      }, "Terms changed", "alt")) : null));
  }
  if (["reserved", "checked_in"].includes(res.status)) {
    const [pk, all] = await Promise.all([api(`/api/reservations/${res.id}/packages`), api("/api/packages")]);
    const free = all.filter((p) => p.active && !pk.some((x) => x.id === p.id));
    const sel = h("select", { name: "package_id", "aria-label": "Package" }, free.map((p) => h("option", { value: p.id }, `${p.name} · ${money(p.price)} ${PER_LABEL[p.per]}`)));
    const mode = h("select", { name: "mode", "aria-label": "How it is charged" }, [["included", "Included in the room rate"], ["extra", "Extra, on top of the rate"]].map(([v, t]) => h("option", { value: v }, t)));
    wrap.append(card("Packages (meals, parking, transfers)", pk.length ? table(["Package", "#Price", "Basis", "Charged", ""], pk.map((p) => h("tr", {}, h("td", {}, p.name), h("td", { class: "num" }, money(p.price)), h("td", {}, PER_LABEL[p.per]), h("td", {}, p.mode === "included" ? "included in the rate" : "extra"),
      h("td", {}, btn("Remove", async () => { await api(`/api/reservations/${res.id}/packages/remove`, "POST", { package_id: p.id }); return reload(); }, "Removed", "alt"))))) : h("p", { class: "muted" }, "No packages on this booking. They are posted by the night audit."),
      free.length && can(me, "stays") ? h("form", { onsubmit: act(async () => { await api(`/api/reservations/${res.id}/packages`, "POST", { package_id: +sel.value, mode: mode.value }); return reload(); }, "Package added") }, h("div", { class: "row" }, field("Package", sel, null), field("Charged", mode, null)), h("p", {}, h("button", { class: "btn sm", type: "submit" }, "Add package"))) : null));
  }
  return wrap;
}
const PER_LABEL = { night: "per night", person_night: "per person per night", stay: "once per stay" };

/* ---------- guests ---------- */
async function guestsView() {
  const list = await api("/api/guests" + (sub.gq ? `?q=${encodeURIComponent(sub.gq)}` : ""));
  const out = h("div", {}, h("h2", {}, "Guests"), h("form", { class: "searchbar", onsubmit: (e) => { e.preventDefault(); sub.gq = fd(e).q; render(); } }, h("input", { name: "q", value: sub.gq ?? "", placeholder: "Name, phone, email, company or passport", "aria-label": "Search guests" }), h("button", { class: "btn alt sm", type: "submit" }, "Search")));
  const dups = await api("/api/guests/duplicates").catch(() => []);
  if (dups.length) out.append(card(`Possible duplicate profiles (${dups.length})`, h("p", { class: "muted" }, "Same email, phone or passport with a similar name. Merging moves every booking and bill to one profile and cannot be undone."),
    dups.map((d) => h("div", { class: "opt" }, h("div", {}, d.guests.map((g) => h("div", {}, h("b", {}, g.name), ` · ${[g.email, g.phone].filter(Boolean).join(" · ") || "no contact"} · ${g.bookings} booking${g.bookings === 1 ? "" : "s"}`)), h("div", { class: "muted" }, d.reasons.join(", "))),
      h("div", {}, ...d.guests.filter((g) => g.id !== d.suggested_keep).map((g) => btn(`Merge ${g.name} into ${d.guests.find((x) => x.id === d.suggested_keep).name}`, async () => {
        if (!await yes(`Merge "${g.name}" into "${d.guests.find((x) => x.id === d.suggested_keep).name}"? All bookings and bills move; this cannot be undone.`, { label: "Merge", danger: true })) throw new Error("Cancelled");
        const r = await api("/api/guests/merge", "POST", { keep_id: d.suggested_keep, merge_id: g.id }); toast(`Merged: ${r.reservations_moved} bookings moved`); }, null)), " ",
        btn("Not the same person", () => api("/api/guests/not-duplicate", "POST", { a_id: d.suggested_keep, b_id: d.guests.find((x) => x.id !== d.suggested_keep).id }), "Noted", "alt"))))));
  out.append(table(["Name", "Phone", "Company", "Nationality", "#Stays", "Last stay", ""], list.map((g) => h("tr", {}, h("td", {}, g.name, g.vip ? [" ", pill("vip", "ok")] : null, g.blacklisted ? [" ", pill("do not book", "bad")] : null), h("td", {}, g.phone), h("td", {}, g.company), h("td", {}, g.nationality), h("td", { class: "num" }, g.stays), h("td", {}, g.last_stay ?? ""),
    h("td", {}, btn("Open", async () => { sub.guest = g.id; return; }, null, "alt"))))));
  if (sub.guest) {
    const p = await api(`/api/guests/${sub.guest}`), g = p.guest;
    const keys = [["name", "Name"], ["phone", "Phone"], ["email", "Email"], ["company", "Company"], ["tax_id", "Tax ID"], ["state", "State / region"], ["address", "Address"], ["nationality", "Nationality"], ["gender", "Gender"], ["date_of_birth", "Date of birth (YYYY-MM-DD)"],
      ["tags", "Tags (vegetarian, early_riser ...)"], ["room_prefs", "Room preferences (high_floor, quiet ...)"], ["id_type", "ID type"], ["id_number", "ID number"], ["passport_no", "Passport no."], ["passport_issue_place", "Passport issue place"], ["passport_issue_date", "Passport issue date", "date"], ["passport_expiry", "Passport expiry", "date"], ["visa_no", "Visa no."], ["visa_type", "Visa type"], ["visa_expiry", "Visa expiry", "date"], ["arrived_from", "Arrived from"], ["next_destination", "Next destination"], ["purpose_of_visit", "Purpose of visit"], ["notes", "Notes"]];
    out.append(card(`Profile: ${g.name}`, h("p", { class: "muted" }, `${p.summary.completed_or_current_stays} stays, billed ${money(p.summary.total_billed)}${g.consent_at ? ` · consent recorded ${g.consent_at.slice(0, 10)}` : " · no consent recorded yet"}`),
      h("form", { onsubmit: act(async (e) => { const d = fd(e); const body = Object.fromEntries(keys.map(([k]) => [k, d[k] ?? ""])); body.vip = d.vip === "on"; body.blacklisted = d.blacklisted === "on"; if (d.consent === "on") body.consent = true; await api(`/api/guests/${g.id}`, "PATCH", body); }, "Guest saved") },
        h("div", { class: "row" }, keys.map(([k, l, t]) => F(k, l, { v: g[k], t }))),
        h("div", { class: "row" }, h("label", { class: "check" }, h("input", { type: "checkbox", name: "vip", checked: !!g.vip }), h("span", {}, "VIP")), h("label", { class: "check" }, h("input", { type: "checkbox", name: "blacklisted", checked: !!g.blacklisted }), h("span", {}, "Do not book")), h("label", { class: "check" }, h("input", { type: "checkbox", name: "consent" }), h("span", {}, "Guest has given consent (recorded now)"))),
        h("p", {}, h("button", { class: "btn", type: "submit" }, "Save guest"), " ", btn("Show full ID details", async () => { const purpose = await ask("Why do you need the full ID details? (recorded in the audit log)"); const v = await api(`/api/guests/${g.id}/reveal`, "POST", { purpose }); await noticeDialog("ID details", "This view was recorded.", Object.entries(v).filter(([, x]) => x).map(([k, x]) => `${k.replace("_", " ")}: ${x}`).join("\n") || "Nothing stored."); return STAY; }, null, "alt"), " ", ["owner"].includes(me.role) ? [link(`/api/guests/${g.id}/export`, "Export data (JSON)"), " ", btn("Erase personal data", async () => { if (!await yes("Erase this guest's personal data? Invoices are kept without their details. This cannot be undone.")) throw new Error("Cancelled"); await api(`/api/guests/${g.id}/erase`, "POST", { reason: await ask("Reason (request, retention policy ...)") }); delete sub.guest; }, "Erased", "danger")] : null)),
      table(["Code", "Stay", "Room", "Status", "#Billed"], p.stays.map((s) => h("tr", {}, h("td", {}, s.code), h("td", {}, `${s.check_in} → ${s.check_out}`), h("td", {}, s.room_number ?? s.room_type), h("td", {}, pill(s.status)), h("td", { class: "num" }, money(s.billed)))))));
    const cs = await api(`/api/guests/${sub.guest}/consents`);
    const labels = { data_processing: "Keep my details for registration and legal reporting", marketing_email: "Offers by email", marketing_sms: "Offers by SMS", marketing_whatsapp: "Offers by WhatsApp" };
    out.append(card("Consent", h("p", { class: "muted" }, "Every grant and withdrawal is kept, with who recorded it and when. The latest one counts. This software does not send marketing messages yet; the record is here so any future sending (or your own mailing list) can check it."),
      table(["Purpose", "Now", "Since", "Source", ""], Object.entries(cs.purposes).map(([k, v]) => h("tr", {}, h("td", {}, labels[k]), h("td", {}, v.granted ? pill("granted", "ok") : pill(v.at ? "withdrawn" : "not given", v.at ? "bad" : "")), h("td", {}, v.at ? v.at.slice(0, 10) : "—"), h("td", {}, v.source ?? "—"),
        h("td", {}, btn(v.granted ? "Record withdrawal" : "Record consent", async () => { const note = await optText(v.granted ? "Withdraw consent" : "Record consent", "Note (how it was given or withdrawn)"); await api(`/api/guests/${sub.guest}/consents`, "POST", { purpose: k, granted: !v.granted, note }); }, "Recorded", "alt"))))),
      cs.history.length ? h("details", {}, h("summary", {}, `History (${cs.history.length})`), table(["When", "Purpose", "What", "By", "Note"], [...cs.history].reverse().map((e) => h("tr", {}, h("td", {}, e.at.slice(0, 16).replace("T", " ")), h("td", {}, labels[e.purpose] ?? e.purpose), h("td", {}, e.granted ? "granted" : "withdrawn"), h("td", {}, e.by_user ?? e.source), h("td", {}, e.note))))) : null));
  }
  return out;
}

/* ---------- rooms ---------- */
async function roomsView() {
  const items = [["board", "Room board"], ["map", "Floor map"], ["tasks", "Cleaning tasks"], ["maint", "Maintenance"], ["lost", "Lost & found"]], which = cur("rooms", items);
  const out = h("div", {}, h("h2", {}, "Rooms and housekeeping"), subtabs("rooms", items));
  const canOoo = ["owner", "manager", "front_desk"].includes(me.role);
  if (which === "map") { out.append(await floorMapSection(canOoo)); return out; }
  if (which === "board") {
    const rooms = await api("/api/rooms");
    out.append(h("div", { class: "rooms" }, rooms.map((r) => h("div", { class: "room" },
      h("b", {}, r.number), " ", pill(r.state === "vacant" ? r.hk_status : r.state), r.dnd ? [" ", pill("DND", "warn")] : null, h("small", {}, r.room_type + (r.floor ? " · " + r.floor : "")), h("small", {}, r.occupant ? `${r.occupant} (to ${r.departs})` : r.ooo_reason ? "Out of order: " + r.ooo_reason : "Vacant"),
      h("p", { class: "actions" }, roomActions(r, canOoo))))));
  } else if (which === "tasks") {
    const [tasks, emps] = await Promise.all([api("/api/hk/tasks"), api("/api/employees").catch(() => [])]);
    const hkStaff = emps.filter((e) => /house/i.test(e.department));
    out.append(h("p", {}, btn("Generate today's list", async () => { const r = await api("/api/hk/generate", "POST", {}); toast(`${r.created} new tasks`); return; })));
    const sel = h("select", { "aria-label": "Assign to" }, (hkStaff.length ? hkStaff : emps).map((e) => h("option", { value: e.id }, e.name)));
    out.append(h("p", {}, sel, " ", btn("Assign all unassigned", async () => { const ids = tasks.filter((t) => !t.assigned_to && t.status !== "done").map((t) => t.id); if (!ids.length) throw new Error("Nothing to assign"); await api("/api/hk/assign", "POST", { task_ids: ids, employee_id: +sel.value }); }, "Assigned")));
    out.append(table(["Room", "Task", "Assigned", "Status", ""], tasks.map((t) => h("tr", {}, h("td", {}, t.room), h("td", {}, t.type), h("td", {}, t.assignee ?? "—"), h("td", {}, pill(t.status)), h("td", {}, t.status !== "done" ? [btn("Start", () => api(`/api/hk/tasks/${t.id}`, "PATCH", { status: "in_progress" }), null, "alt"), " ", btn("Done", () => api(`/api/hk/tasks/${t.id}`, "PATCH", { status: "done" }))] : null)))));
  } else if (which === "maint") {
    const [orders, rooms] = await Promise.all([api("/api/work-orders"), api("/api/rooms")]);
    out.append(card("New work order", formOf([F("room_id", "Room", { opts: [["", "No room (public area)"], ...rooms.map((r) => [r.id, r.number])] }), F("title", "Problem", { req: true }), F("priority", "Priority", { opts: [["normal", "Normal"], ["low", "Low"], ["high", "High"], ["urgent", "Urgent"]] }), h("label", { class: "check" }, h("input", { type: "checkbox", name: "blocks" }), h("span", {}, "Take the room out of order until fixed"))], (d) => api("/api/work-orders", "POST", { room_id: d.room_id ? +d.room_id : null, title: d.title, priority: d.priority, blocks_room: d.blocks === "on" }), "Create", "Work order created")));
    out.append(table(["#", "Room", "Problem", "Priority", "Status", ""], orders.map((o) => h("tr", {}, h("td", {}, o.id), h("td", {}, o.room ?? o.location), h("td", {}, o.title), h("td", {}, pill(o.priority)), h("td", {}, pill(o.status)), h("td", {}, ["open", "in_progress"].includes(o.status) ? [btn("In progress", () => api(`/api/work-orders/${o.id}`, "PATCH", { status: "in_progress" }), null, "alt"), " ", btn("Done", () => api(`/api/work-orders/${o.id}`, "PATCH", { status: "done" }), "Closed")] : null)))));
  } else {
    const [items2, rooms] = await Promise.all([api("/api/lost-found"), api("/api/rooms")]);
    out.append(card("Log a found item", formOf([F("description", "What was found", { req: true }), F("room_id", "Room", { opts: [["", "Public area"], ...rooms.map((r) => [r.id, r.number])] }), F("found_where", "Where")], (d) => api("/api/lost-found", "POST", { description: d.description, room_id: d.room_id ? +d.room_id : null, found_where: d.found_where }), "Log item", "Logged")));
    out.append(table(["Found", "Item", "Room", "Last guest", "Status", ""], items2.map((i) => h("tr", {}, h("td", {}, i.found_on), h("td", {}, i.description), h("td", {}, i.room ?? i.found_where), h("td", {}, i.guest_name ? `${i.guest_name} (${i.code})` : "—"), h("td", {}, pill(i.status)), h("td", {}, i.status === "stored" ? [btn("Returned", async () => api(`/api/lost-found/${i.id}`, "PATCH", { status: "returned", handled_note: await ask("Returned to whom?") }), null, "alt"), " ", btn("Disposed", () => api(`/api/lost-found/${i.id}`, "PATCH", { status: "disposed" }), null, "alt")] : null)))));
  }
  return out;
}

/* ---------- restaurant ---------- */
let activeOrder = null;
async function restaurantView() {
  const items = [["floor", "Tables & orders"], ["stock", "Stock & recipes"]], which = cur("rest", items);
  const out = h("div", {}, h("h2", {}, "Restaurant"), subtabs("rest", items));
  const menu = await api("/api/menu");
  if (which === "stock") {
    const [stock, rep] = await Promise.all([api("/api/stock"), api(`/api/stock/report?from=${today().slice(0, 8)}01&to=${today()}`)]);
    out.append(h("div", { class: "grid" }, card("New stock item", formOf([F("name", "Name", { req: true }), F("unit", "Unit", { v: "kg" }), F("reorder_level", "Reorder at", { t: "number", step: "any", v: 0 })], (d) => api("/api/stock", "POST", { name: d.name, unit: d.unit, reorder_level: +d.reorder_level }), "Add", "Stock item added")),
      card("Recipe (what one portion uses)", formOf([F("menu_item_id", "Menu item", { opts: menu.items.map((m) => [m.id, m.name]) }), F("stock_item_id", "Ingredient", { opts: stock.map((s) => [s.id, s.name]) }), F("qty", "Quantity per portion", { t: "number", step: "any", min: 0, req: true })], (d) => api(`/api/menu/${d.menu_item_id}/recipe`, "PUT", { lines: [{ stock_item_id: +d.stock_item_id, qty: +d.qty }] }), "Set recipe", "Recipe saved (replaces the previous one)"))));
    out.append(h("p", { class: "muted" }, `This month: cost of goods sold ${money(rep.cost_of_goods_sold)}, wastage ${money(rep.wastage_cost)}.${rep.negative_stock.length ? " Negative stock: " + rep.negative_stock.join(", ") : ""}`));
    out.append(table(["Item", "#In stock", "Unit", "#Avg cost", ""], stock.map((s) => h("tr", {}, h("td", {}, s.name, s.low ? [" ", pill("low", "bad")] : null), h("td", { class: "num" }, s.qty), h("td", {}, s.unit), h("td", { class: "num" }, money(s.avg_cost)),
      h("td", {}, btn("Purchase", async () => { await api(`/api/stock/${s.id}/moves`, "POST", { kind: "purchase", qty: +await ask("Quantity bought?"), unit_cost: toMinor(await ask("Cost per unit?")) }); }, "Stock updated", "alt"), " ", btn("Wastage", async () => { await api(`/api/stock/${s.id}/moves`, "POST", { kind: "wastage", qty: +await ask("Quantity wasted?") }); }, "Recorded", "alt"))))));
    return out;
  }
  out.append(h("div", { class: "rooms" }, menu.tables.map((t) => h("div", { class: "room" }, h("b", {}, t.name), h("small", {}, t.seats + " seats"), h("p", {},
    t.open_order_id ? btn("Open order #" + t.open_order_id, () => { activeOrder = t.open_order_id; }) : btn("Start order", async () => { activeOrder = (await api("/api/orders", "POST", { table_id: t.id })).id; }, null, "alt"))))),
    h("p", {}, btn("Takeaway order", async () => { activeOrder = (await api("/api/orders", "POST", {})).id; }, null, "alt")));
  if (activeOrder) {
    const o = await api(`/api/orders/${activeOrder}`).catch(() => null);
    if (!o || o.status !== "open") activeOrder = null;
    else {
      const picked = new Set();
      const mods = Object.fromEntries(await Promise.all(menu.items.map(async (m) => [m.id, await api(`/api/menu/${m.id}/modifiers`)])));
      const billable = o.items.filter((i) => i.status !== "void" && i.billed_folio_id == null);
      out.append(h("div", { class: "grid" }, card(`Order #${o.id}${o.table_name ? " · " + o.table_name : " · takeaway"}`,
        table(["", "Item", "#Qty", "#Total", "Status", ""], o.items.map((i) => h("tr", {}, h("td", {}, i.status !== "void" && i.billed_folio_id == null ? h("input", { type: "checkbox", "aria-label": `Bill ${i.name} separately`, onchange: (e) => { e.target.checked ? picked.add(i.id) : picked.delete(i.id); } }) : null), h("td", {}, i.name, i.note ? h("small", { class: "muted" }, ` · ${i.note}`) : null), h("td", { class: "num" }, i.qty), h("td", { class: "num" }, money(i.qty * i.unit_price)), h("td", {}, pill(i.billed_folio_id ? "billed" : i.status === "void" ? "cancelled" : i.status, i.billed_folio_id ? "ok" : undefined)),
          h("td", {}, i.status !== "void" && !i.billed_folio_id ? btn("Void", async () => api(`/api/orders/${o.id}/items/${i.id}/void`, "POST", { reason: await ask("Reason for voiding?") }), null, "alt") : null)))),
        h("p", {}, `Unbilled: subtotal ${money(o.subtotal)} · tax ${money(o.tax)} · `, h("b", {}, "total " + money(o.total))),
        h("p", { class: "actions" }, btn("Send to kitchen / bar", async () => { const k = await api(`/api/orders/${o.id}/kitchen`, "POST"); toast("Sent: " + k.tickets.map((t) => `${t.station}: ${t.items.map((i) => `${i.qty}× ${i.name}`).join(", ")}`).join(" | ")); window.open(`/api/documents/kot/${o.id}`, "_blank", "noopener"); }, null, "alt"),
          btn("Move table", async () => { const name = await ask("Move to which table (name)?"); const t = menu.tables.find((x) => x.name === name); if (!t) throw new Error("No such table"); await api(`/api/orders/${o.id}/transfer`, "POST", { table_id: t.id }); }, "Moved", "alt"),
          btn("Void order", async () => { await api(`/api/orders/${o.id}/void`, "POST", { reason: await ask("Reason for voiding the whole order?") }); activeOrder = null; }, null, "danger"))),
        card("Add items", h("div", {}, menu.items.map((m) => { const ms = mods[m.id]; return h("span", { class: "chip" }, btn(`${m.name} · ${money(m.price)}`, () => api(`/api/orders/${o.id}/items`, "POST", { menu_item_id: m.id, qty: 1 }), null, "alt"), ms.length ? btn("+ options", async () => { const pickName = await ask(`Options for ${m.name}: ${ms.map((x) => `${x.name} (+${money(x.price)})`).join(", ")}. Type one or more names, comma separated.`); const ids = pickName.split(",").map((s) => ms.find((x) => x.name.toLowerCase() === s.trim().toLowerCase())?.id).filter(Boolean); await api(`/api/orders/${o.id}/items`, "POST", { menu_item_id: m.id, qty: 1, modifier_ids: ids, note: await optText("Kitchen note") }); }, null, "alt") : null); })),
          h("h3", {}, "Bill"), billForm(o, billable, picked))));
    }
  }
  return out;
}
function billForm(o, billable, picked) {
  const type = F("type", "Payment", { opts: [["cash", "Cash"], ["card", "Card"], ["upi", "UPI / wallet"], ["room", "Charge to room"]] });
  const roomBox = h("div", { hidden: true }, rowOf(F("room_number", "Room number"), F("guest_name", "Guest name (ask the guest)")));
  type.querySelector("select").addEventListener("change", (e) => { roomBox.hidden = e.target.value !== "room"; });
  return h("form", { onsubmit: act(async (e) => {
    const d = fd(e); const body = d.type === "room" ? { type: "room", room_number: d.room_number, guest_name: d.guest_name } : { type: d.type };
    if (picked.size) body.item_ids = [...picked]; if (d.service === "on") body.service_charge = true;
    if (d.discount) { body.discount_amount = toMinor(d.discount); body.discount_reason = d.discount_reason; }
    const r = await api(`/api/orders/${o.id}/bill`, "POST", body); if (r.order_closed) activeOrder = null; if (r.folio_id && r.invoice_no) window.open(`/api/documents/receipt/${r.folio_id}`, "_blank", "noopener"); return r;
  }, (r) => (r.invoice_no ? `Paid · ${r.invoice_no}` : "Posted to the room folio") + (r.order_closed ? "" : ` · ${r.items_remaining} item(s) left on the order`)) },
    type, roomBox, rowOf(F("discount", "Discount (before tax, optional)", { t: "number", step: "any", min: 0 }), F("discount_reason", "Discount reason")),
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "service" }), h("span", {}, "Guest asks to add the optional service charge")),
    h("p", { class: "muted" }, "Tick items in the order to bill only those (split bill); otherwise everything unbilled is billed."),
    h("p", {}, h("button", { class: "btn", type: "submit", disabled: !billable.length }, "Close bill")));
}

/* ---------- accounts / city ledger ---------- */
async function accountsView() {
  const [aging, accts] = await Promise.all([api("/api/ar/aging"), api("/api/accounts")]);
  const canEdit = ["owner", "manager", "accountant"].includes(me.role);
  const out = h("div", {}, h("h2", {}, "Company and agent accounts"));
  if (canEdit) out.append(card("New account", formOf([F("name", "Name", { req: true }), F("type", "Type", { opts: [["corporate", "Corporate"], ["agent", "Travel agent"], ["ota", "OTA"], ["other", "Other"]] }), F("tax_id", "Tax ID"), F("credit_limit", "Credit limit (0 = none)", { t: "number", step: "any", v: 0 }), F("terms_days", "Payment terms (days)", { t: "number", v: 30 }), F("commission_bp", "Commission (basis points, 1000 = 10%)", { t: "number", v: 0 })], (d) => api("/api/accounts", "POST", { name: d.name, type: d.type, tax_id: d.tax_id, credit_limit: toMinor(d.credit_limit), terms_days: +d.terms_days, commission_bp: +d.commission_bp }), "Add account", "Account added")));
  out.append(h("div", { class: "kpis" }, ["current", "d1_30", "d31_60", "d61_90", "d90_plus"].map((b) => h("div", { class: "kpi" }, h("span", {}, { current: "Not yet due", d1_30: "1–30 days late", d31_60: "31–60", d61_90: "61–90", d90_plus: "90+" }[b]), h("b", {}, money(aging.buckets[b]))))));
  out.append(h("h3", {}, "Outstanding invoices"), table(["Account", "Invoice", "Due", "#Outstanding", "Late", ""], aging.entries.map((e) => h("tr", {}, h("td", {}, e.account), h("td", {}, e.invoice_no), h("td", {}, e.due_on), h("td", { class: "num" }, money(e.outstanding)), h("td", {}, e.days_overdue ? `${e.days_overdue} days` : ""),
    h("td", {}, canEdit ? btn("Record payment", async () => { await api(`/api/ar/${e.id}/payments`, "POST", { amount: toMinor(await ask("Amount received?", major(e.outstanding))), method: await ask("Method (bank, cash, cheque)?", "bank"), reference: await optText("Payment reference") }); }, "Payment recorded") : null)))),
    h("p", {}, link("/api/exports/ar-aging", "Download aging (CSV)")));
  if (canEdit && accts.length) out.append(await contractRatesCard(accts));
  out.append(h("h3", {}, "Accounts"), table(["Name", "Type", "Terms", "#Limit", "#Outstanding", ""], accts.map((a) => h("tr", {}, h("td", {}, a.name), h("td", {}, a.type), h("td", {}, `${a.terms_days} days`), h("td", { class: "num" }, a.credit_limit ? money(a.credit_limit) : "none"), h("td", { class: "num" }, money(a.outstanding)), h("td", {}, link(`/api/documents/statement/${a.id}`, "Statement"))))));
  return out;
}

let ratesAccount = null;
async function contractRatesCard(accts) {
  ratesAccount ??= accts[0].id;
  const [rates, types] = await Promise.all([api(`/api/accounts/${ratesAccount}/rates`), api("/api/room-types")]);
  const pick = h("select", { "aria-label": "Account", onchange: (e) => { ratesAccount = +e.target.value; render(); } }, accts.map((a) => h("option", { value: a.id, selected: a.id === ratesAccount }, a.name)));
  return card("Negotiated (contract) rates", h("p", { class: "muted" }, "A booking made for this account is priced at its negotiated rate for those nights. It replaces the list rate and length-of-stay discounts; extra-person charges still apply. Promo codes cannot be added on top."), h("p", {}, pick),
    rates.length ? table(["Room type", "From", "To", "Days", "#Rate", "Note", ""], rates.map((x) => h("tr", {}, h("td", {}, x.room_type), h("td", {}, x.start_date), h("td", {}, x.end_date), h("td", {}, x.dow_mask === 127 ? "every day" : "some days"), h("td", { class: "num" }, money(x.amount)), h("td", {}, x.note), h("td", {}, btn("Remove", () => api(`/api/account-rates/${x.id}`, "DELETE"), "Removed", "alt"))))) : h("p", { class: "muted" }, "No negotiated rates for this account."),
    formOf([F("room_type_id", "Room type", { opts: types.map((t) => [t.id, t.name]) }), F("start_date", "From", { t: "date", v: today(), req: true }), F("end_date", "To", { t: "date", v: addD(today(), 365), req: true }), F("amount", "Rate per night", { t: "number", step: "any", min: 0, req: true }), F("note", "Note (optional)")],
      (d) => api(`/api/accounts/${ratesAccount}/rates`, "POST", { room_type_id: +d.room_type_id, start_date: d.start_date, end_date: d.end_date, amount: toMinor(d.amount), note: d.note }), "Add rate", "Rate added"));
}

/* ---------- staff & payroll ---------- */
async function staffView() {
  const items = [["staff", "Staff"], ["payroll", "Payroll runs"], ["roster", "Roster"], ["pack", "Country pack"]], which = cur("staff", items);
  const [emps, runs] = await Promise.all([api("/api/employees"), api("/api/payroll-runs")]);
  const canEdit = ["owner", "manager", "accountant"].includes(me.role);
  const out = h("div", {}, h("h2", {}, "Staff and payroll"), subtabs("staff", items));
  if (which === "staff") {
    out.append(table(["Name", "Department", "Pay", "#Rate", "Shift", ""], emps.filter((e) => e.active).map((e) => h("tr", {}, h("td", {}, e.name), h("td", {}, e.department), h("td", {}, e.pay_type), h("td", { class: "num" }, money(e.base_amount) + (e.pay_type === "hourly" ? "/h" : "/mo")),
      h("td", {}, e.on_shift ? pill("checked_in") : "—"), h("td", { class: "actions" }, btn(e.on_shift ? "Clock out" : "Clock in", () => api(`/api/employees/${e.id}/${e.on_shift ? "clock-out" : "clock-in"}`, "POST", {}), e.on_shift ? "Clocked out" : "Clocked in"),
        canEdit ? [btn("Allowance", () => addComponent(e, "earning"), null, "alt"), btn("Deduction", () => addComponent(e, "deduction"), null, "alt"), btn("Details", async () => { sub.emp = e.id; }, null, "alt")] : null)))));
    if (canEdit) {
      out.append(card("Add employee", formOf([F("name", "Name", { req: true }), F("department", "Department", { req: true }), F("job_title", "Job title"), F("pay_type", "Pay type", { opts: [["monthly", "Monthly salary"], ["hourly", "Hourly"]] }), F("base_amount", "Salary or hourly rate", { t: "number", step: "any", min: 0, req: true })], (d) => api("/api/employees", "POST", { name: d.name, department: d.department, job_title: d.job_title, pay_type: d.pay_type, base_amount: toMinor(d.base_amount) }), "Add", "Employee added")));
      const e = emps.find((x) => x.id === sub.emp);
      if (e) out.append(card(`Details: ${e.name}`, e.components.length ? table(["Component", "Type", "Value", ""], e.components.map((c) => h("tr", {}, h("td", {}, c.name), h("td", {}, c.type), h("td", {}, c.calc === "fixed" ? money(c.value) : `${c.value / 100}% of base`), h("td", {}, btn("Remove", () => api(`/api/pay-components/${c.id}`, "DELETE"), null, "alt")))) ) : h("p", { class: "muted" }, "No allowances or deductions."),
        formOf([F("bank_account", "Bank account", { v: e.bank_account }), F("region", "Region / state (for statutory slabs)", { v: e.region }), F("tax_id", "Tax ID", { v: e.tax_id }), F("statutory_exempt", "Exempt from rules (ids, comma separated)", { v: e.statutory_exempt })], (d) => api(`/api/employees/${e.id}`, "PATCH", d), "Save details", "Saved")));
    }
  } else if (which === "payroll") {
    if (canEdit) out.append(card("New payroll run", formOf([F("period_start", "From", { t: "date", v: today().slice(0, 8) + "01", req: true }), F("period_end", "To", { t: "date", v: today(), req: true })], (d) => api("/api/payroll-runs", "POST", d), "Calculate draft", "Draft run created")));
    for (const r of canEdit ? runs : []) {
      const d = await api(`/api/payroll-runs/${r.id}`);
      out.append(card(`${r.period_start} → ${r.period_end}`, pill(r.status, r.status === "draft" ? "warn" : "ok"), " ", r.status === "finalized" ? link(`/api/exports/payroll-bank?run=${r.id}`, "Bank file (CSV)") : null,
        table(["Employee", "#Hours", "#Overtime", "#Gross", "#Deductions", "#Net", ""], d.payslips.map((p) => h("tr", {}, h("td", {}, p.name, p.detail.warnings.length ? h("small", { class: "muted" }, " · " + p.detail.warnings.join(" ")) : null), h("td", { class: "num" }, p.regular_hours), h("td", { class: "num" }, p.overtime_hours), h("td", { class: "num" }, money(p.gross)), h("td", { class: "num" }, money(p.deductions)), h("td", { class: "num" }, money(p.net)), h("td", {}, link(`/api/documents/payslip/${p.id}`, "Payslip"))))),
        h("p", {}, `Total net ${money(d.totals.net)} · gross ${money(d.totals.gross)} · employer cost ${money(d.totals.employer_cost)} `, r.status === "draft" ? [btn("Recalculate", () => api(`/api/payroll-runs/${r.id}/recalculate`, "POST"), "Recalculated", "alt"), " ", btn("Finalize", async () => { if (!await yes("Finalizing locks this run permanently. Continue?")) throw new Error("Cancelled"); await api(`/api/payroll-runs/${r.id}/finalize`, "POST"); }, "Finalized")] : null)));
    }
  } else if (which === "roster") {
    const [f, t] = [today(), addD(today(), 6)]; const shifts = await api(`/api/roster?from=${f}&to=${t}`);
    if (canEdit) out.append(card("Add shift", formOf([F("employee_id", "Employee", { opts: emps.filter((e) => e.active).map((e) => [e.id, e.name]) }), F("shift_date", "Date", { t: "date", v: today(), req: true }), F("start_time", "Start", { t: "time", v: "09:00", req: true }), F("end_time", "End", { t: "time", v: "17:00", req: true }), F("department", "Department")], (d) => api("/api/roster", "POST", { ...d, employee_id: +d.employee_id }), "Add shift", "Shift added")));
    out.append(table(["Date", "Employee", "Start", "End", ""], shifts.map((s) => h("tr", {}, h("td", {}, s.shift_date), h("td", {}, s.name), h("td", {}, s.start_time), h("td", {}, s.end_time), h("td", {}, canEdit ? btn("Remove", () => api(`/api/roster/${s.id}`, "DELETE"), null, "alt") : null)))));
  } else {
    const p = await api("/api/payroll-packs");
    out.append(card("Statutory rules (country packs)", h("p", { class: "muted" }, "A pack adds statutory deductions and employer contributions. Packs that are not marked reviewed are drafts: they only apply after the owner acknowledges the risk, and every payslip records which pack made it."),
      table(["Pack", "Status", "Version", ""], p.available.map((x) => h("tr", {}, h("td", {}, `${x.code}: ${x.name}`), h("td", {}, pill(x.status, x.status === "reviewed" ? "ok" : "warn")), h("td", {}, x.version), h("td", {}, h("details", {}, h("summary", {}, "What to verify"), h("ul", {}, x.verify.map((v) => h("li", {}, v)))))))),
      ["owner", "manager"].includes(me.role) ? formOf([F("payroll_pack", "Use pack", { opts: [["", "None"], ...p.available.map((x) => [x.code, x.code])], v: p.selected }), F("payroll_region", "Default region / state", { v: p.region }), F("payroll_pack_ack", "I have reviewed the draft rules with my accountant", { opts: [["0", "No: do not apply draft packs"], ["1", "Yes: apply the draft pack"]], v: p.acknowledged_draft ? "1" : "0" })], (d) => api("/api/settings", "PUT", d), "Save", "Saved") : null));
  }
  return out;
}
async function addComponent(e, type) {
  const name = await ask(`Name of the ${type} for ${e.name}?`), kind = await ask("Fixed amount (f) or percent of base pay (p)?", "f");
  const raw = await ask(kind.toLowerCase().startsWith("p") ? "Percent of base pay (e.g. 12)" : "Amount");
  await api(`/api/employees/${e.id}/components`, "POST", kind.toLowerCase().startsWith("p") ? { name, type, calc: "percent_of_base", value: Math.round(parseFloat(raw) * 100) } : { name, type, calc: "fixed", value: toMinor(raw) });
}

/* ---------- reports ---------- */
async function reportsView() {
  const [from, to] = range();
  const [s, src, flashR] = await Promise.all([api(`/api/reports/summary?from=${from}&to=${to}`), api(`/api/reports/sources?from=${from}&to=${to}`), api(`/api/reports/flash?date=${today()}`)]);
  const k = (l, v) => h("div", { class: "kpi" }, h("span", {}, l), h("b", {}, v));
  const out = h("div", {}, h("h2", {}, "Reports"), h("form", { onsubmit: act((e) => { const d = fd(e); sessionStorage.setItem("rf", d.from); sessionStorage.setItem("rt", d.to); }) }, rowOf(F("from", "From", { t: "date", v: from }), F("to", "To", { t: "date", v: to }), h("div", {}, h("button", { class: "btn", type: "submit" }, "Update")))));
  out.append(h("div", { class: "kpis" }, k("Occupancy", s.occupancy_pct + "%"), k("ADR", money(s.adr)), k("RevPAR", money(s.revpar)), k("TRevPAR", money(s.trevpar)), k("GOPPAR", money(s.goppar)), k("Net revenue", money(s.net_revenue)), k("Operating profit (GOP)", money(s.gross_operating_profit)), k("Outstanding folios", money(s.open_folio_balance)),
    k("Restaurant orders", s.restaurant.paid_orders), k("Average check", money(s.restaurant.average_check)), k("Payroll (finalized)", money(s.payroll_gross_finalized)), k("Credit notes", money(s.credit_notes.amount)), k("Labour cost / revenue", s.labour_cost_pct_of_revenue == null ? "—" : s.labour_cost_pct_of_revenue + "%")));
  out.append(h("div", { class: "grid" }, card("Revenue by department", table(["Department", "#Revenue", "#Tax"], s.revenue_by_department.map((d) => h("tr", {}, h("td", {}, d.dept), h("td", { class: "num" }, money(d.revenue)), h("td", { class: "num" }, money(d.tax)))))),
    card("Payments by method", table(["Method", "#Total"], s.payments_by_method.map((d) => h("tr", {}, h("td", {}, d.method), h("td", { class: "num" }, money(d.total)))))),
    card("Bookings by source", table(["Source", "#Bookings", "#Nights", "#Room revenue"], src.map((d) => h("tr", {}, h("td", {}, d.source), h("td", { class: "num" }, d.reservations), h("td", { class: "num" }, d.room_nights), h("td", { class: "num" }, money(d.room_revenue)))))),
    card(`Manager's flash: ${flashR.date}`, h("p", {}, `Arrivals ${flashR.arrivals} · departures ${flashR.departures} · in house ${flashR.in_house_now} · no-shows ${flashR.no_shows}`), h("p", {}, `Occupancy ${flashR.occupancy_pct}% · ADR ${money(flashR.adr)} · revenue ${money(flashR.total_revenue)}`))));
  const q = `from=${from}&to=${to}`;
  out.append(card("Downloads (CSV, opens in any spreadsheet)", h("p", { class: "actions" }, [["invoices", "Invoices with tax columns"], ["payments", "Payments"], ["credit-notes", "Credit notes"], ["guest-register", "Guest register"], ["foreign-guest-register", "Foreign-guest register (Form C data)"], ["audit", "Audit log"]].map(([n, l]) => link(`/api/exports/${n}?${q}`, l)))),
    ["owner", "manager"].includes(me.role) ? formOf([F("category", "Category", { opts: [["Utilities", "Utilities"], ["Supplies", "Supplies"], ["Maintenance", "Maintenance"], ["Marketing", "Marketing"], ["Commissions", "Commissions"], ["Other", "Other"]] }), F("amount", "Amount", { t: "number", step: "any", min: 0, req: true }), F("description", "Note")], (d) => api("/api/expenses", "POST", { category: d.category, amount: toMinor(d.amount), description: d.description }), "Record expense", "Expense recorded (feeds GOP and GOPPAR)") : null);
  return out;
}

/* ---------- channels & messages ---------- */
async function channelsView() {
  const items = [["messages", "Guest messages"], ["ical", "Calendar sync (iCal)"], ["cm", "Channel manager link"], ["web", "Online booking"]], which = cur("ch", items);
  const out = h("div", {}, h("h2", {}, "Channels and messages"), subtabs("ch", items));
  if (which === "messages") {
    const msgs = await api("/api/messages");
    out.append(h("p", { class: "muted" }, "Messages are saved here. Without a messaging provider, use the send link to open WhatsApp, your email app or SMS with the text filled in, then mark it sent."), h("p", {}, btn("Queue tomorrow's pre-arrival messages", async () => { const r = await api("/api/messages/pre-arrival", "POST"); toast(`${r.queued} queued`); }), " ", btn("Send queued via provider", async () => { const r = await api("/api/messages/flush", "POST"); toast(r.skipped ?? `${r.sent} sent, ${r.failed} failed`); }, null, "alt")));
    out.append(table(["Guest", "Channel", "To", "Message", "Status", ""], msgs.map((m) => h("tr", {}, h("td", {}, m.code ?? ""), h("td", {}, m.channel), h("td", {}, m.to_addr), h("td", {}, m.subject || m.body.slice(0, 50)), h("td", {}, pill(m.status)), h("td", { class: "actions" }, m.manual_link ? [h("a", { href: m.manual_link, target: "_blank", rel: "noopener" }, "Send"), btn("Mark sent", () => api(`/api/messages/${m.id}/sent`, "POST"), null, "alt")] : null)))));
  } else if (which === "ical") {
    const [feeds, types] = await Promise.all([api("/api/ical-feeds"), api("/api/room-types")]);
    out.append(h("p", { class: "muted" }, "iCal shares which nights are sold out and reads other calendars (Airbnb, Booking.com, Google) to block your inventory. It carries no prices and updates with a delay of minutes to hours, so it reduces but cannot remove the risk of a double booking. A channel manager (see the next tab) is the real fix."));
    out.append(card("Add calendar", formOf([F("room_type_id", "Room type", { opts: types.map((t) => [t.id, t.name]) }), F("name", "Name", { req: true, v: "Calendar" }), F("direction", "Direction", { opts: [["export", "Publish my availability (give this link to the other site)"], ["import", "Read another calendar (paste its link)"]] }), F("url", "Calendar link (for reading)", { ph: "https://" })], (d) => api("/api/ical-feeds", "POST", { ...d, room_type_id: +d.room_type_id }), "Add", "Calendar added")));
    out.append(h("p", {}, btn("Sync now", async () => { const r = await api("/api/ical/sync", "POST"); toast(r.results.map((x) => `${x.feed}: ${x.error ?? "ok"}`).join("; ") || "No calendars to read"); })));
    out.append(table(["Name", "Type", "Direction", "Link", "Last sync", ""], feeds.map((f) => h("tr", {}, h("td", {}, f.name), h("td", {}, f.room_type), h("td", {}, f.direction), h("td", {}, f.direction === "export" ? `${location.origin}/ical/${f.token}.ics` : f.url), h("td", {}, f.last_error ? pill(f.last_error, "bad") : f.last_sync ?? "—"), h("td", {}, btn("Remove", () => api(`/api/ical-feeds/${f.id}`, "DELETE"), null, "alt"))))));
  } else if (which === "cm") {
    const [st, box] = await Promise.all([api("/api/settings"), api("/api/channel/outbox")]);
    out.append(card("Channel manager link", h("p", { class: "muted" }, "StayRetto does not connect to Booking.com, Airbnb or similar directly (they require a certified connectivity partner). This is the signed link a channel manager needs: we post availability updates to its URL, and it posts reservations to ours. Ask your provider for their webhook details."),
      h("p", {}, "Reservations endpoint: ", h("code", {}, `${location.origin}/api/webhooks/channel`), " (signature header x-signature = HMAC-SHA256 of the body with the shared secret)"),
      formOf([F("channel_webhook_url", "Provider's URL for availability updates", { v: st.channel_webhook_url }), F("channel_inbound_secret", "Shared secret", { v: st.channel_inbound_secret })], (d) => api("/api/settings", "PUT", d), "Save", "Saved"), h("p", {}, btn("Send queued updates now", async () => { const r = await api("/api/channel/flush", "POST"); toast(r.skipped ?? `${r.sent} sent, ${r.failed} failed`); }, null, "alt"))));
    out.append(await channexCard());
    out.append(table(["#", "Kind", "Status", "Tries", "Error", "Queued"], box.map((b) => h("tr", {}, h("td", {}, b.id), h("td", {}, b.kind), h("td", {}, pill(b.status)), h("td", {}, b.attempts), h("td", {}, b.error), h("td", {}, b.created_at.slice(0, 16))))));
  } else {
    const st = await api("/api/settings");
    out.append(card("Online booking and guest links", h("p", { class: "muted" }, "Turns on a public booking page. Guests pick dates and book without paying online (no card details are collected). Set the public address so confirmation messages carry a working check-in link."),
      formOf([F("online_booking_enabled", "Online booking page", { opts: [["0", "Off"], ["1", "On"]], v: st.online_booking_enabled }), F("public_base_url", "Public address of this site", { v: st.public_base_url, ph: "https://hotel.example.com" }), F("messages_enabled", "Guest messages", { opts: [["1", "On"], ["0", "Off"]], v: st.messages_enabled }), F("message_webhook_url", "Messaging provider URL (optional)", { v: st.message_webhook_url }), F("message_webhook_secret", "Messaging provider secret", { v: st.message_webhook_secret }), F("payment_webhook_secret", "Payment-gateway webhook secret", { v: st.payment_webhook_secret }), F("embed_origins", "Websites allowed to embed the booking page (https://www.example.com, up to 5)", { v: st.embed_origins, ph: "https://www.myhotel.com" }), F("display_currency_rates", "Display currencies for guests: one per line, like USD 0.012 (1 unit of your currency in that currency). Guests are always charged in your currency.", { v: st.display_currency_rates, area: true })], (d) => api("/api/settings", "PUT", d), "Save", "Saved"),
      h("p", {}, "Booking page: ", link("/book.html", `${location.origin}/book.html`)),
      st.embed_origins ? h("div", {}, h("p", { class: "muted" }, "Paste this into your own website (only the sites listed above can show it):"), h("pre", { class: "code" }, `<iframe src="${location.origin}/book.html?embed=1" title="Book a room" width="100%" height="760" style="border:0"></iframe>`)) : h("p", { class: "muted" }, "To show the booking form inside your own website, list that site above and save; a snippet to paste will appear here.")));
    out.append(await metasearchCard());
  }
  return out;
}


/* ---------- floor plan: editor (Setup) and live map (Rooms) ---------- */
function roomActions(r, canOoo) {
  return [["dirty", "clean", "inspected"].filter((s) => s !== r.hk_status).map((st) => btn("Mark " + st, () => api(`/api/rooms/${r.id}/housekeeping`, "POST", { status: st }))),
    r.state === "occupied" ? btn(r.dnd ? "Clear DND" : "Do not disturb", () => api(`/api/rooms/${r.id}/dnd`, "POST", { on: !r.dnd }), null, "alt") : null,
    canOoo && r.state === "vacant" ? btn("Take out of order", async () => { await api(`/api/rooms/${r.id}/out-of-order`, "POST", { from: today(), reason: await ask("Why is the room out of order?") }); }, null, "alt") : null,
    canOoo && r.state === "out_of_order" ? btn("Back in service", () => api(`/api/rooms/${r.id}/out-of-order`, "POST", { from: null })) : null];
}
const KIND_LABEL = { corridor: "Corridor", stairs: "Stairs", lift: "Lift", lobby: "Lobby", reception: "Reception", restaurant: "Restaurant", entrance: "Entrance", toilet: "Toilets", storage: "Storage", other: "Space" };
const stateOf = (r) => (r.state === "occupied" ? "occupied" : r.state === "out_of_order" ? "ooo" : r.hk_status === "dirty" ? "dirty" : "vacant");

/** Draw one floor as a grid. Rooms and spaces are positioned with grid lines; empty cells are buttons when the grid is editable. */
function drawFloor(floor, { editable = false, selected = null, byState = false, onCell, onPick, onDrop, onNudge } = {}) {
  const grid = h("div", { class: "fp-grid", role: "group", "aria-label": `Plan of ${floor.name}`, style: { gridTemplateColumns: `repeat(${floor.cols}, var(--cell))`, gridTemplateRows: `repeat(${floor.rows}, var(--cell))` } });
  const used = new Set();
  const mark = (it) => { for (let i = 0; i < it.w; i++) for (let j = 0; j < it.h; j++) used.add(`${it.x + i},${it.y + j}`); };
  const place = (el, it) => { el.style.gridColumn = `${it.x + 1} / span ${it.w}`; el.style.gridRow = `${it.y + 1} / span ${it.h}`; return el; };
  const dropOn = (el, x, y) => { if (!editable) return el; el.addEventListener("dragover", (e) => e.preventDefault()); el.addEventListener("drop", (e) => { e.preventDefault(); onDrop?.(e.dataTransfer.getData("text/plain"), x, y); }); return el; };
  for (const it of [...floor.elements, ...floor.rooms]) mark(it);
  if (editable) for (let y = 0; y < floor.rows; y++) for (let x = 0; x < floor.cols; x++) if (!used.has(`${x},${y}`))
    grid.append(place(dropOn(h("button", { type: "button", class: "fp-cell", "aria-label": `Add something at column ${x + 1}, row ${y + 1}`, onclick: () => onCell?.(x, y) }, "+"), x, y), { x, y, w: 1, h: 1 }));
  for (const e of floor.elements) {
    const el = place(h("button", { type: "button", class: "fp-el kind-" + e.kind + (selected === "e" + e.id ? " sel" : ""), title: `${KIND_LABEL[e.kind]}${e.label ? ": " + e.label : ""}`, draggable: editable ? "true" : null, disabled: !editable,
      onclick: () => onPick?.({ type: "element", id: e.id }), ondragstart: (ev) => ev.dataTransfer.setData("text/plain", "e" + e.id) }, e.label || KIND_LABEL[e.kind]), e);
    grid.append(el);
  }
  for (const r of floor.rooms) {
    const label = byState ? `${r.number}, ${r.room_type}, ${stateOf(r)}${r.occupant ? ", " + r.occupant : ""}` : `${r.number}, ${r.room_type}`;
    const el = place(h("button", { type: "button", class: "fp-room" + (byState ? " state-" + stateOf(r) : "") + (selected === "r" + r.id ? " sel" : ""), "aria-label": label, title: label, draggable: editable ? "true" : null,
      onclick: () => onPick?.({ type: "room", id: r.id }), ondragstart: (ev) => ev.dataTransfer.setData("text/plain", "r" + r.id),
      onkeydown: (ev) => { const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key]; if (editable && d) { ev.preventDefault(); onNudge?.("r" + r.id, r.x + d[0], r.y + d[1]); } } }, h("b", {}, r.number), h("small", {}, byState ? stateOf(r) : r.room_type)), r);
    if (!byState) el.style.background = r.color;
    grid.append(el);
  }
  return h("div", { class: "fp-wrap" }, grid);
}

function floorTabs(plan, key, extra) {
  const chosen = plan.floors.find((f) => f.id === sub[key]) ?? plan.floors[0];
  return [chosen, h("nav", { class: "subtabs", "aria-label": "Floors" }, plan.floors.map((f) => h("button", { type: "button", "aria-current": f.id === chosen?.id ? "page" : null, onclick: () => { sub[key] = f.id; sub.fpSel = null; render(); } }, f.name)), extra)];
}

async function floorMapSection(canOoo) {
  const plan = await api("/api/floor-plan");
  const wrap = h("div", {});
  if (!plan.floors.length) return h("p", { class: "muted" }, "No floor plan yet. An owner or manager can build one under Setup > Floor plan.");
  const [floor, tabs] = floorTabs(plan, "mapFloor");
  wrap.append(tabs);
  const pick = floor.rooms.find((r) => "r" + r.id === sub.mapSel);
  wrap.append(h("p", { class: "legend" }, [["vacant", "Vacant and clean"], ["occupied", "Occupied"], ["dirty", "Needs cleaning"], ["ooo", "Out of order"]].map(([k, l]) => h("span", {}, h("i", { class: "sw state-" + k }), l))));
  wrap.append(h("div", { class: "fp-layout" }, drawFloor(floor, { byState: true, selected: sub.mapSel, onPick: (it) => { sub.mapSel = "r" + it.id; render(); } }),
    h("div", { class: "card fp-panel", "aria-live": "polite" }, pick
      ? [h("h3", {}, `Room ${pick.number}`), h("p", { class: "muted" }, `${pick.room_type} · ${stateOf(pick)}${pick.occupant ? " · " + pick.occupant + " (to " + pick.departs + ")" : ""}${pick.ooo_reason ? " · " + pick.ooo_reason : ""}`), h("p", { class: "actions" }, roomActions(pick, canOoo))]
      : h("p", { class: "muted" }, "Select a room to see who is in it and to change its housekeeping state."))));
  return wrap;
}

async function floorPlanEditor() {
  const plan = await api("/api/floor-plan");
  const out = h("div", {});
  const note = h("p", { class: "muted" }, "Build your hotel here: add floors, put rooms where they really are, and mark corridors, stairs, the lift and the restaurant. Click an empty square to add something, drag rooms to move them, or select one and use the arrow keys. Changes take effect straight away, and the system refuses any change that would oversell a night or move a guest's room from under them.");
  out.append(note);
  const noRooms = plan.floors.every((f) => !f.rooms.length) && !plan.unplaced.length;

  // room types: names, rates, colours
  const typesCard = (card("Room types and colours", table(["Type", "#Rate", "Sleeps", "Colour", ""], plan.types.map((t) => h("tr", {}, h("td", {}, t.name), h("td", { class: "num" }, money(t.base_rate)), h("td", {}, `${t.max_adults} adult${t.max_adults === 1 ? "" : "s"}, ${t.max_children} child${t.max_children === 1 ? "" : "ren"}`),
    h("td", {}, h("input", { type: "color", value: t.color, "aria-label": `Colour for ${t.name}`, class: "colorpick", onchange: act((e) => api(`/api/room-types/${t.id}`, "PATCH", { color: e.target.value })) })),
    h("td", { class: "actions" }, btn("Edit", async () => { const nm = await ask("Name", t.name); const rate = await ask("Standard rate per night", major(t.base_rate)); await api(`/api/room-types/${t.id}`, "PATCH", { name: nm, base_rate: toMinor(rate) }); }, "Saved", "alt"),
      btn("Delete", () => api(`/api/room-types/${t.id}`, "DELETE"), "Room type deleted", "alt"))))),
    formOf([F("name", "New room type", { req: true, ph: "Deluxe sea view" }), F("base_rate", "Standard rate per night", { t: "number", step: "any", req: true }), F("max_adults", "Sleeps adults", { t: "number", v: 2, min: 1 })], (d) => api("/api/room-types", "POST", { name: d.name, base_rate: toMinor(d.base_rate), max_adults: +d.max_adults }), "Add room type", "Room type added")));

  if (!plan.types.length) { out.append(h("p", { class: "muted" }, "Add at least one room type first."), typesCard); return out; }
  const typeOpts = plan.types.map((t) => [t.id, t.name]);

  if (noRooms) out.append(card("Quick start: build the whole hotel", h("p", { class: "muted" }, "Tell us the shape of the hotel and we lay it out. You can move and rename everything afterwards."),
    formOf([F("floors", "Number of floors", { t: "number", v: 3, min: 1, max: 40 }), F("per", "Rooms on each floor", { t: "number", v: 8, min: 1, max: 100 }), F("room_type_id", "Room type for all", { opts: typeOpts }), F("numbering", "Room numbers", { opts: [["floor_hundreds", "By floor: 101, 102 ... 201, 202"], ["sequential", "One running list: 1, 2, 3 ..."]] }), F("first", "Name of the first floor (optional)", { ph: "Ground floor" })],
      (d) => api("/api/floor-plan/quick-layout", "POST", { floors: +d.floors, rooms_per_floor: +d.per, room_type_id: +d.room_type_id, numbering: d.numbering, first_floor_name: d.first || undefined }), "Build my hotel", "Layout created")));

  const floorForm = card("Add a floor", formOf([F("name", "Floor name", { req: true, ph: "Second floor" }), F("cols", "Squares across", { t: "number", v: 12, min: 2, max: 40 }), F("rows", "Squares down", { t: "number", v: 8, min: 2, max: 40 })],
    async (d) => { const r = await api("/api/floors", "POST", { name: d.name, cols: +d.cols, rows: +d.rows }); sub.planFloor = r.id; sub.fpSel = null; }, "Add floor", "Floor added"));
  if (!plan.floors.length) { out.append(floorForm, typesCard); return out; }

  const [floor, tabs] = floorTabs(plan, "planFloor");
  out.append(tabs);
  const sel = sub.fpSel ?? null;
  const selRoom = floor.rooms.find((r) => "r" + r.id === sel), selEl = floor.elements.find((e) => "e" + e.id === sel);
  const moveTo = async (what, x, y) => { const [kind, id] = [what[0], Number(what.slice(1))]; await api(kind === "r" ? `/api/floor-plan/rooms/${id}` : `/api/floor-plan/elements/${id}`, "PATCH", { x, y }); sub.fpSel = what; };

  out.append(h("p", { class: "legend" }, plan.types.map((t) => h("span", {}, h("i", { class: "sw", style: { background: t.color } }), t.name))));
  out.append(h("div", { class: "fp-layout" },
    drawFloor(floor, { editable: true, selected: sel,
      onCell: (x, y) => { sub.fpSel = { add: true, x, y }; sub.fpAdd = { x, y }; render(); },
      onPick: (it) => { sub.fpSel = (it.type === "room" ? "r" : "e") + it.id; sub.fpAdd = null; render(); },
      onDrop: (what, x, y) => act(() => moveTo(what, x, y))(), onNudge: (what, x, y) => act(() => moveTo(what, x, y))() }),
    h("div", { class: "fp-panel" },
      sub.fpAdd ? card(`Add at column ${sub.fpAdd.x + 1}, row ${sub.fpAdd.y + 1}`,
        formOf([F("number", "Room number", { req: true, ph: `${floor.name.match(/\d+/)?.[0] ?? "1"}01` }), F("room_type_id", "Room type", { opts: typeOpts }), F("w", "Squares wide", { t: "number", v: 1, min: 1, max: 8 }), F("h", "Squares high", { t: "number", v: 1, min: 1, max: 8 })],
          async (d) => { await api("/api/floor-plan/rooms", "POST", { floor_id: floor.id, room_type_id: +d.room_type_id, number: d.number, x: sub.fpAdd.x, y: sub.fpAdd.y, w: +d.w, h: +d.h }); sub.fpAdd = null; }, "Add room", "Room added"),
        h("p", {}, "Or add a space: ", formOf([F("kind", "Kind", { opts: Object.entries(KIND_LABEL) }), F("label", "Label (optional)"), F("w", "Wide", { t: "number", v: 2, min: 1, max: 8 }), F("h", "High", { t: "number", v: 1, min: 1, max: 8 })],
          async (d) => { await api("/api/floor-plan/elements", "POST", { floor_id: floor.id, kind: d.kind, label: d.label, x: sub.fpAdd.x, y: sub.fpAdd.y, w: +d.w, h: +d.h }); sub.fpAdd = null; }, "Add space", "Space added")))
      : selRoom ? card(`Room ${selRoom.number}`, h("p", { class: "muted" }, `${selRoom.room_type} · ${stateOf(selRoom)}${selRoom.occupant ? " · " + selRoom.occupant : ""}`),
        formOf([F("number", "Room number", { v: selRoom.number, req: true }), F("room_type_id", "Room type", { opts: typeOpts, v: selRoom.room_type_id }), F("floor_id", "Floor", { opts: plan.floors.map((f) => [f.id, f.name]), v: floor.id }), F("x", "Column", { t: "number", v: selRoom.x + 1, min: 1 }), F("y", "Row", { t: "number", v: selRoom.y + 1, min: 1 }), F("w", "Wide", { t: "number", v: selRoom.w, min: 1, max: 8 }), F("h", "High", { t: "number", v: selRoom.h, min: 1, max: 8 }), F("notes", "Notes (view, bed type ...)", { v: selRoom.notes })],
          async (d) => { const moved = +d.floor_id !== floor.id; await api(`/api/floor-plan/rooms/${selRoom.id}`, "PATCH", { number: d.number, room_type_id: +d.room_type_id, floor_id: +d.floor_id, ...(moved ? {} : { x: +d.x - 1, y: +d.y - 1 }), w: +d.w, h: +d.h, notes: d.notes }); if (moved) { sub.planFloor = +d.floor_id; } }, "Save room", "Room saved"),
        h("p", {}, btn("Remove room", async () => { if (!await yes(`Remove room ${selRoom.number}? A room that was never used is deleted; one with history is taken out of the hotel and can be restored.`)) throw new Error("Cancelled"); const r = await api(`/api/floor-plan/rooms/${selRoom.id}`, "DELETE"); sub.fpSel = null; toast(r.deleted ? "Room deleted" : "Room removed from the hotel (history kept)"); }, null, "danger")))
      : selEl ? card(`${KIND_LABEL[selEl.kind]}${selEl.label ? ": " + selEl.label : ""}`,
        formOf([F("kind", "Kind", { opts: Object.entries(KIND_LABEL), v: selEl.kind }), F("label", "Label", { v: selEl.label }), F("x", "Column", { t: "number", v: selEl.x + 1, min: 1 }), F("y", "Row", { t: "number", v: selEl.y + 1, min: 1 }), F("w", "Wide", { t: "number", v: selEl.w, min: 1, max: 8 }), F("h", "High", { t: "number", v: selEl.h, min: 1, max: 8 })],
          (d) => api(`/api/floor-plan/elements/${selEl.id}`, "PATCH", { kind: d.kind, label: d.label, x: +d.x - 1, y: +d.y - 1, w: +d.w, h: +d.h }), "Save space", "Space saved"),
        h("p", {}, btn("Delete space", async () => { await api(`/api/floor-plan/elements/${selEl.id}`, "DELETE"); sub.fpSel = null; }, null, "danger")))
      : card("Nothing selected", h("p", { class: "muted" }, "Click an empty square (+) to add a room or a space, or click a room to edit it. Drag a room onto an empty square to move it.")))));

  out.append(h("div", { class: "grid" },
    card(`Floor settings: ${floor.name}`, formOf([F("name", "Name", { v: floor.name, req: true }), F("cols", "Squares across", { t: "number", v: floor.cols, min: 2, max: 40 }), F("rows", "Squares down", { t: "number", v: floor.rows, min: 2, max: 40 })], (d) => api(`/api/floors/${floor.id}`, "PATCH", { name: d.name, cols: +d.cols, rows: +d.rows }), "Save floor", "Floor saved"),
      h("p", {}, btn("Delete this floor", async () => { if (!await yes(`Delete ${floor.name}? It must be empty.`)) throw new Error("Cancelled"); await api(`/api/floors/${floor.id}`, "DELETE"); sub.planFloor = null; }, "Floor deleted", "danger"))),
    card("Add many rooms at once", formOf([F("room_type_id", "Room type", { opts: typeOpts }), F("prefix", "Prefix (optional)", { ph: "A-" }), F("from", "First number", { t: "number", v: (plan.floors.indexOf(floor) + 1) * 100 + 1, min: 0 }), F("to", "Last number", { t: "number", v: (plan.floors.indexOf(floor) + 1) * 100 + 10, min: 0 })],
      (d) => api("/api/floor-plan/rooms/bulk", "POST", { floor_id: floor.id, room_type_id: +d.room_type_id, prefix: d.prefix, from: +d.from, to: +d.to }), `Add to ${floor.name}`, "Rooms added")),
    floorForm));

  if (plan.unplaced.length) out.append(card("Rooms not on any floor yet", table(["Room", ""], plan.unplaced.map((r) => h("tr", {}, h("td", {}, r.number), h("td", {}, btn(`Place on ${floor.name}`, () => api(`/api/floor-plan/rooms/${r.id}`, "PATCH", { floor_id: floor.id }), "Placed", "alt")))))));
  if (plan.removed.length) out.append(card("Removed rooms (history kept)", table(["Room", "Was on", ""], plan.removed.map((r) => h("tr", {}, h("td", {}, r.number), h("td", {}, r.floor), h("td", {}, btn("Restore", () => api(`/api/floor-plan/rooms/${r.id}/restore`, "POST"), "Room restored", "alt")))))));
  out.append(typesCard);
  return out;
}

/* ---------- setup ---------- */
const FEE_OPTS = [["none", "Nothing"], ["first_night", "The first night"], ["percent", "A percentage of the stay"], ["fixed", "A fixed amount"]];
const feeShown = (kind, v) => (kind === "percent" ? String((v ?? 0) / 100) : kind === "fixed" ? major(v ?? 0) : "0");
const feeSent = (kind, v) => (kind === "percent" ? Math.round(parseFloat(v || 0) * 100) : kind === "fixed" ? toMinor(v || "0") : 0);
/** Dialog fields for cancellation, no-show and deposit terms (hotel default and rate plan edit). */
const policyFields = (p = {}) => [
  { name: "cancel_free_hours", label: "Free cancellation until (hours before arrival; empty = always free)", type: "number", min: 0, value: p.cancel_free_hours ?? "" },
  { name: "cancel_fee_kind", label: "After that, cancelling costs", options: FEE_OPTS, value: p.cancel_fee_kind ?? "none", half: true }, { name: "cancel_fee_value", label: "Percentage (e.g. 50) or fixed amount", type: "number", step: "any", min: 0, value: feeShown(p.cancel_fee_kind, p.cancel_fee_value), half: true },
  { name: "noshow_fee_kind", label: "A no-show costs", options: FEE_OPTS, value: p.noshow_fee_kind ?? "none", half: true }, { name: "noshow_fee_value", label: "Percentage or fixed amount", type: "number", step: "any", min: 0, value: feeShown(p.noshow_fee_kind, p.noshow_fee_value), half: true },
  { name: "deposit_pct", label: "Deposit required (percent of the stay, 0 = none)", type: "number", step: "any", min: 0, value: String((p.deposit_bp ?? 0) / 100), half: true }, { name: "deposit_due_hours", label: "Deposit due within (hours of booking)", type: "number", min: 1, value: p.deposit_due_hours ?? 24, half: true }];
const policyBody = (d) => ({ cancel_free_hours: d.cancel_free_hours === "" ? null : +d.cancel_free_hours, cancel_fee_kind: d.cancel_fee_kind, cancel_fee_value: feeSent(d.cancel_fee_kind, d.cancel_fee_value), noshow_fee_kind: d.noshow_fee_kind, noshow_fee_value: feeSent(d.noshow_fee_kind, d.noshow_fee_value), deposit_bp: Math.round(parseFloat(d.deposit_pct || 0) * 100), deposit_due_hours: +d.deposit_due_hours || 24 });
async function editDefaultPolicy() {
  const cur = await api("/api/policy/default");
  const v = await formDialog({ title: "Hotel default terms", wide: true, submit: "Save default terms", intro: `Now: ${cur.text}\n\nThese apply to new bookings on rates that set no terms of their own. Bookings already made keep the terms they were made under.`, fields: policyFields(cur.policy) });
  if (!v) throw new Error("Cancelled");
  await api("/api/settings", "PUT", { default_policy: JSON.stringify(policyBody(v)) });
}
async function editRatePlan(p) {
  const v = await formDialog({ title: `Edit rate plan ${p.code}`, wide: true, submit: "Save plan", intro: "Bookings already made keep the terms they were made under; the change applies to new bookings.",
    fields: [{ name: "name", label: "Name", required: true, value: p.name }, { name: "adjust_type", label: "Priced as", options: [["percent_bp", "Percent of standard rate"], ["fixed", "Fixed amount added"], ["none", "Same as standard"]], value: p.adjust_type, half: true },
      { name: "adjust_value", label: "Adjustment (percent or amount, negative to discount)", type: "number", step: "any", value: p.adjust_type === "percent_bp" ? String(p.adjust_value / 100) : p.adjust_type === "fixed" ? major(p.adjust_value) : "0", half: true }, ...policyFields(p)] });
  if (!v) throw new Error("Cancelled");
  await api(`/api/rate-plans/${p.id}`, "PATCH", { name: v.name, adjust_type: v.adjust_type, adjust_value: v.adjust_type === "percent_bp" ? Math.round(parseFloat(v.adjust_value) * 100) : v.adjust_type === "fixed" ? toMinor(v.adjust_value) : 0, ...policyBody(v) });
}
let gridFrom = null, gridPlan = "";
async function rateGridView(types) {
  gridFrom ??= today();
  const [g, plans, edits] = await Promise.all([api(`/api/rates/grid?from=${gridFrom}&days=14${gridPlan ? `&plan_id=${gridPlan}` : ""}`), api("/api/rate-plans"), api("/api/rates/edits")]);
  const wrap = h("div", {});
  const form = h("form", { class: "bulk", onsubmit: act(async (e) => {
    const d = fd(e), mask = [...e.target.querySelectorAll("input[name=dow]:checked")].reduce((m, i) => m | (1 << +i.value), 0);
    const ids = [...e.target.querySelectorAll("input[name=rt]:checked")].map((i) => +i.value);
    const body = { room_type_ids: ids, from: d.from, to: d.to, dow_mask: mask || 127, ...(gridPlan && { rate_plan_id: +gridPlan }) };
    if (d.rate !== "") body.rate = toMinor(d.rate);
    if (d.min_los) body.min_los = +d.min_los; if (d.max_los) body.max_los = +d.max_los;
    if (d.action === "stop") body.stop_sell = true; if (d.action === "cta") body.cta = true; if (d.action === "ctd") body.ctd = true; if (d.action === "clear") { body.clear = true; body.dow_mask = 127; }
    await api("/api/rates/bulk", "POST", body);
  }, "Rates updated") },
    h("div", { class: "row" }, F("from", "From", { t: "date", v: gridFrom, req: true }), F("to", "To", { t: "date", v: addD(gridFrom, 6), req: true }), F("rate", "Set rate per night (optional)", { t: "number", step: "any", min: 0 }),
      F("action", "Restriction", { opts: [["", "None"], ["stop", "Stop sell"], ["cta", "Closed to arrival"], ["ctd", "Closed to departure"], ["clear", "Clear all restrictions in the range"]] }), F("min_los", "Minimum nights", { t: "number", min: 1 }), F("max_los", "Maximum nights", { t: "number", min: 1 })),
    h("fieldset", {}, h("legend", {}, "Room types"), types.map((t) => h("label", { class: "check" }, h("input", { type: "checkbox", name: "rt", value: t.id, checked: true }), h("span", {}, t.name)))),
    h("fieldset", {}, h("legend", {}, "Days of the week (none ticked = every day)"), ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((n, i) => h("label", { class: "check" }, h("input", { type: "checkbox", name: "dow", value: i }), h("span", {}, n)))),
    h("p", {}, h("button", { class: "btn", type: "submit" }, "Apply to all selected")));
  const cell = (t, x) => h("td", { class: x.stop_sell ? "stop" : "", tabindex: 0, title: `${t.name} ${x.date}`, onclick: () => { form.elements.from.value = x.date; form.elements.to.value = x.date; form.elements.rate.focus(); } },
    h("b", {}, money(x.rate)), h("small", {}, [x.stop_sell ? "STOP" : null, x.cta ? "CTA" : null, x.ctd ? "CTD" : null, x.min_los ? `min ${x.min_los}` : null, x.max_los ? `max ${x.max_los}` : null].filter(Boolean).join(" ")));
  const headCell = (dt) => h("th", {}, h("small", {}, new Date(dt + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "short", timeZone: "UTC" })), h("br", {}), dt.slice(5));
  const gridTable = h("div", { class: "tapescroll" }, h("table", { class: "rgrid" }, h("thead", {}, h("tr", {}, h("th", {}, ""), g.dates.map(headCell))),
    h("tbody", {}, g.types.map((t) => h("tr", {}, h("th", { scope: "row" }, t.name), t.days.map((x) => cell(t, x)))))));
  wrap.append(h("h3", {}, "Rate grid"), h("p", { class: "muted" }, "Rates and restrictions per room type and day. One edit below changes many room types and dates at once. Click a day to start an edit from it."),
    h("div", { class: "actions" }, h("button", { class: "icon-btn", type: "button", "aria-label": "Earlier", onclick: () => { gridFrom = addD(gridFrom, -7); render(); } }, icon("left")), h("button", { class: "btn alt sm", type: "button", onclick: () => { gridFrom = today(); render(); } }, "Today"), h("button", { class: "icon-btn", type: "button", "aria-label": "Later", onclick: () => { gridFrom = addD(gridFrom, 7); render(); } }, icon("right"))),
    gridTable);
  const undoable = edits.find((e) => !e.undone_at);
  const planSel = h("select", { "aria-label": "Rate plan shown and edited", onchange: (e) => { gridPlan = e.target.value; render(); } }, [h("option", { value: "" }, "Standard rate"), ...plans.filter((p) => p.active !== 0).map((p) => h("option", { value: p.id, selected: String(p.id) === gridPlan }, `${p.code}: ${p.name}`))]);
  wrap.append(card("Edit many at once", h("p", {}, h("label", { for: "grid-plan" }, "Rate plan shown above and changed by this form: "), planSel), form,
    h("p", { class: "muted" }, undoable ? `Last change: ${undoable.summary} (${undoable.at.slice(0, 16).replace("T", " ")}${undoable.by_user ? ", " + undoable.by_user : ""}).` : "No recent bulk change to undo."),
    h("p", {}, undoable ? btn("Undo the last bulk change", async () => { await api("/api/rates/undo", "POST"); }, "Undone", "alt") : null)));
  return wrap;
}
async function setupView() {
  const items = [["hotel", "Hotel & tax"], ["plan", "Floor plan"], ["rooms", "Rooms & rates"], ["grid", "Rate grid"], ["menu", "Restaurant menu"], ["people", "Users & security"]], which = cur("setup", items);
  const [types, st] = await Promise.all([api("/api/room-types"), api("/api/settings")]);
  const out = h("div", {}, h("h2", {}, "Setup"), subtabs("setup", items));
  if (which === "plan") { out.append(await floorPlanEditor()); return out; }
  if (which === "grid") { out.append(await rateGridView(types)); return out; }
  if (which === "hotel") {
    const tax = await api("/api/tax-rules");
    out.append(card("Hotel details (printed on invoices)", formOf([F("hotel_name", "Hotel name", { v: st.hotel_name }), F("hotel_address", "Address", { v: st.hotel_address, area: true }), F("hotel_phone", "Phone", { v: st.hotel_phone }), F("hotel_email", "Email", { v: st.hotel_email }), F("security_alert_email", "Security alerts go to (blank = the email above)", { v: st.security_alert_email }), F("tax_id_label", "Tax ID label (GSTIN, VAT no., EIN)", { v: st.tax_id_label }), F("hotel_tax_id", "Your tax ID", { v: st.hotel_tax_id }), F("home_state", "Your state/region (place of supply)", { v: st.home_state }), F("currency", "Currency (ISO)", { v: st.currency, maxlength: 3 }), F("invoice_footer", "Invoice footer", { v: st.invoice_footer, area: true })], (d) => api("/api/settings", "PUT", d), "Save", "Saved")));
    const dp = await api("/api/policy/default");
    out.append(card("Cancellation, no-show and deposit terms (hotel default)", h("p", {}, dp.text), h("p", { class: "muted" }, "Used for new bookings on rates that set no terms of their own, and shown to guests on the booking page and in confirmations. Existing bookings keep the terms they were made under."),
      h("p", {}, btn("Edit default terms", editDefaultPolicy, "Default terms saved", "alt"))));
    out.append(card("Operations", formOf([F("ot_daily_threshold_hours", "Overtime after (hours/day)", { t: "number", v: st.ot_daily_threshold_hours }), F("room_charge_limit", "Room-charge limit (0 = none)", { t: "number", step: "any", v: major(+st.room_charge_limit) }), F("service_charge_bp", "Optional service charge (basis points)", { t: "number", v: st.service_charge_bp }), F("discount_limit_bp", "Front-desk discount limit (basis points of bill)", { t: "number", v: st.discount_limit_bp }), F("require_shift", "Require an open cashier shift for cash", { opts: [["0", "No"], ["1", "Yes"]], v: st.require_shift })], (d) => api("/api/settings", "PUT", { ...d, room_charge_limit: toMinor(d.room_charge_limit), ot_daily_threshold_hours: +d.ot_daily_threshold_hours, service_charge_bp: +d.service_charge_bp, discount_limit_bp: +d.discount_limit_bp }), "Save", "Saved")));
    out.append(card("Business day", h("p", { class: "muted" }, "The hotel's own time zone decides the local date. Automatic night audit closes the day for you once the local time passes the time below; it waits (and warns on the dashboard) if an open restaurant order blocks it."),
      formOf([F("timezone", "Time zone (e.g. Asia/Kolkata, Europe/Madrid)", { v: st.timezone || "UTC" }), F("auto_audit_time", "Automatic night audit at (local, 24 h)", { v: st.auto_audit_time || "02:00" }), F("auto_audit_enabled", "Run night audit automatically", { opts: [["0", "No, a person runs it"], ["1", "Yes, at the time above"]], v: st.auto_audit_enabled === "1" ? "1" : "0" }), F("auto_assign_time", "Assign rooms to today\u2019s arrivals at (local, 24 h)", { v: st.auto_assign_time || "06:00" }), F("auto_assign_enabled", "Assign rooms automatically", { opts: [["0", "No, the desk does it"], ["1", "Yes, at the time above"]], v: st.auto_assign_enabled === "1" ? "1" : "0" })],
        (d) => api("/api/settings", "PUT", { timezone: d.timezone, auto_audit_time: d.auto_audit_time, auto_audit_enabled: d.auto_audit_enabled === "1", auto_assign_time: d.auto_assign_time, auto_assign_enabled: d.auto_assign_enabled === "1" }), "Save", "Saved")));
    out.append(card("Approvals (four-eyes)", h("p", { class: "muted" }, "People who can approve (managers, the owner) are never asked. Anyone else sends a request that a different person must accept before it happens. Discounts above the desk limit always need approval."),
      formOf([F("refund_approval_limit", "Reversals and refunds above this amount need approval (0 = no limit)", { t: "number", step: "any", v: major(+st.refund_approval_limit || 0) }), F("require_approval_rate_override", "A fixed rate on a new booking needs approval", { opts: [["0", "No"], ["1", "Yes"]], v: st.require_approval_rate_override === "1" ? "1" : "0" }), F("require_approval_bulk_edit", "Rate and restriction edits in bulk need approval", { opts: [["0", "No"], ["1", "Yes"]], v: st.require_approval_bulk_edit === "1" ? "1" : "0" })],
        (d) => api("/api/settings", "PUT", { refund_approval_limit: toMinor(d.refund_approval_limit || "0"), require_approval_rate_override: d.require_approval_rate_override === "1", require_approval_bulk_edit: d.require_approval_bulk_edit === "1" }), "Save", "Saved")));
    out.append(card("Tax rules", h("p", { class: "muted" }, "Pick the rule by department and unit price. Split a rate into named parts (for example CGST and SGST), and give an alternative split for guests from another state (for example IGST). Confirm rates with your accountant."),
      table(["Dept", "Name", "Range", "#Rate", "Parts", ""], tax.map((t) => h("tr", {}, h("td", {}, t.dept), h("td", {}, t.name), h("td", {}, `${money(t.min_unit)} – ${t.max_unit == null ? "∞" : money(t.max_unit)}`), h("td", { class: "num" }, t.rate_bp / 100 + "%"), h("td", {}, t.components ? JSON.parse(t.components).map((c) => `${c.name} ${c.share_bp / 100}%`).join(" + ") : "single", t.components_inter ? ` / other state: ${JSON.parse(t.components_inter).map((c) => c.name).join("+")}` : ""), h("td", {}, btn("Delete", () => api(`/api/tax-rules/${t.id}`, "DELETE"), null, "alt"))))),
      formOf([F("dept", "Department", { opts: ["room", "restaurant", "minibar", "laundry", "service_charge", "other"].map((x) => [x, x]) }), F("name", "Name", { req: true }), F("min", "From price", { t: "number", step: "any", v: 0 }), F("max", "To price (blank = no cap)", { t: "number", step: "any" }), F("rate", "Rate %", { t: "number", step: "any", req: true }), F("code", "SAC / HSN code"), F("parts", "Split (e.g. CGST:50,SGST:50)"), F("inter", "Other-state split (e.g. IGST:100)")],
        (d) => { const parse = (s) => s ? s.split(",").map((p) => { const [name, pct] = p.split(":"); return { name: name.trim(), share_bp: Math.round(parseFloat(pct) * 100) }; }) : undefined; return api("/api/tax-rules", "POST", { dept: d.dept, name: d.name, min_unit: toMinor(d.min || "0"), max_unit: d.max ? toMinor(d.max) : null, rate_bp: Math.round(parseFloat(d.rate) * 100), code: d.code, components: parse(d.parts), components_inter: parse(d.inter) }); }, "Add rule", "Rule added")));
    out.append(card("Data and backups", h("p", {}, link("/api/exports/invoices?from=2000-01-01&to=2999-12-31", "All invoices (CSV)"), " · ", link("/api/openapi.json", "API description (OpenAPI)")), me.role === "owner" ? h("p", {}, link("/api/backup", "Download a database backup"), " ", btn("Write a verified backup on the server now", async () => { const r = await api("/api/backup/run", "POST"); toast(`Backup written and verified: ${r.file}`); }, null, "alt")) : null));
  } else if (which === "rooms") {
    const [plans, rules, restr, rooms, promos] = await Promise.all([api("/api/rate-plans"), api("/api/rate-rules"), api("/api/restrictions"), api("/api/rooms"), api("/api/promo-codes")]);
    const tn = (id) => types.find((t) => t.id === id)?.name ?? id;
    out.append(h("div", { class: "grid" },
      card("Room types and rooms", table(["Type", "#Rate", "Rooms"], types.map((t) => h("tr", {}, h("td", {}, t.name), h("td", { class: "num" }, money(t.base_rate)), h("td", {}, rooms.filter((r) => r.room_type === t.name).map((r) => r.number).join(", "))))),
        formOf([F("name", "New type", { req: true }), F("base_rate", "Base rate", { t: "number", step: "any", req: true }), F("max_adults", "Max adults", { t: "number", v: 2 })], (d) => api("/api/room-types", "POST", { name: d.name, base_rate: toMinor(d.base_rate), max_adults: +d.max_adults }), "Add type", "Room type added"),
        formOf([F("number", "Room number", { req: true }), F("room_type_id", "Type", { opts: types.map((t) => [t.id, t.name]) }), F("floor", "Floor")], (d) => api("/api/rooms", "POST", { number: d.number, room_type_id: +d.room_type_id, floor: d.floor }), "Add room", "Room added")),
      card("Seasonal rates", h("p", { class: "muted" }, "The standard rate is each type's base rate. A rule overrides it for a date range; days of the week let weekends cost more. Higher priority wins."),
        table(["Type", "Dates", "Days", "#Rate", ""], rules.map((r) => h("tr", {}, h("td", {}, tn(r.room_type_id)), h("td", {}, `${r.start_date} → ${r.end_date}`), h("td", {}, ["M", "T", "W", "T", "F", "S", "S"].map((d, i) => (r.dow_mask & (1 << i) ? d : "·")).join("")), h("td", { class: "num" }, money(r.amount)), h("td", {}, btn("Delete", () => api(`/api/rate-rules/${r.id}`, "DELETE"), null, "alt")))) ),
        formOf([F("room_type_id", "Room type", { opts: types.map((t) => [t.id, t.name]) }), F("start_date", "From", { t: "date", req: true, v: today() }), F("end_date", "To", { t: "date", req: true, v: addD(today(), 30) }), F("amount", "Rate per night", { t: "number", step: "any", req: true }), F("weekend", "Applies to", { opts: [["all", "Every day"], ["weekend", "Fri and Sat nights only"], ["weekday", "Sun to Thu nights only"]] }), F("rate_plan_id", "Rate plan", { opts: [["", "Standard"], ...plans.map((p) => [p.id, p.code])] })],
          (d) => api("/api/rate-rules", "POST", { room_type_id: +d.room_type_id, start_date: d.start_date, end_date: d.end_date, amount: toMinor(d.amount), dow_mask: { all: 127, weekend: 0b0110000, weekday: 0b1001111 }[d.weekend], priority: d.weekend === "all" ? 0 : 1, rate_plan_id: d.rate_plan_id ? +d.rate_plan_id : null }), "Add rate", "Rate added"))));
    out.append(h("div", { class: "grid" },
      card("Rate plans", table(["Code", "Name", "Adjustment", "Cancellation and deposit", ""], plans.map((p) => h("tr", {}, h("td", {}, p.code), h("td", {}, p.name), h("td", {}, p.adjust_type === "none" ? "—" : p.adjust_type === "percent_bp" ? `${p.adjust_value / 100}%` : money(p.adjust_value)),
        h("td", { class: "muted" }, [p.cancel_free_hours == null ? "hotel default" : `free until ${p.cancel_free_hours} h before; then ${{ none: "no fee", first_night: "first night", percent: (p.cancel_fee_value / 100) + "%", fixed: money(p.cancel_fee_value) }[p.cancel_fee_kind]}`, p.deposit_bp ? `${p.deposit_bp / 100}% deposit within ${p.deposit_due_hours} h` : null].filter(Boolean).join(" · ")), h("td", {}, btn("Edit", () => editRatePlan(p), "Plan saved", "alt"))))),
        formOf([F("code", "Code", { req: true, ph: "NR" }), F("name", "Name", { req: true }), F("adjust_type", "Priced as", { opts: [["percent_bp", "Percent of standard rate"], ["fixed", "Fixed amount added"], ["none", "Same as standard"]] }), F("adjust_value", "Adjustment (percent or amount, negative to discount)", { t: "number", step: "any", v: -10 }),
          F("cancel_free_hours", "Free cancellation until (hours before arrival; empty = always free)", { t: "number", min: 0 }), F("cancel_fee_kind", "After that, cancelling costs", { opts: [["none", "Nothing"], ["first_night", "The first night"], ["percent", "A percentage of the stay"], ["fixed", "A fixed amount"]] }), F("cancel_fee_value", "Percentage (e.g. 50) or fixed amount", { t: "number", step: "any", v: 0 }),
          F("noshow_fee_kind", "A no-show costs", { opts: [["none", "Nothing"], ["first_night", "The first night"], ["percent", "A percentage of the stay"], ["fixed", "A fixed amount"]] }), F("noshow_fee_value", "Percentage or fixed amount", { t: "number", step: "any", v: 0 }),
          F("deposit_pct", "Deposit required (percent of the stay, 0 = none)", { t: "number", step: "any", v: 0 }), F("deposit_due_hours", "Deposit due within (hours of booking)", { t: "number", min: 1, v: 24 })],
        (d) => { const val = (kind, v) => (kind === "percent" ? Math.round(parseFloat(v || 0) * 100) : kind === "fixed" ? toMinor(v || "0") : 0);
          return api("/api/rate-plans", "POST", { code: d.code, name: d.name, adjust_type: d.adjust_type, adjust_value: d.adjust_type === "percent_bp" ? Math.round(parseFloat(d.adjust_value) * 100) : d.adjust_type === "fixed" ? toMinor(d.adjust_value) : 0, refundable: !/non/i.test(d.name),
            ...(d.cancel_free_hours !== "" || +d.deposit_pct > 0 ? { cancel_free_hours: d.cancel_free_hours === "" ? null : +d.cancel_free_hours, cancel_fee_kind: d.cancel_fee_kind, cancel_fee_value: val(d.cancel_fee_kind, d.cancel_fee_value), noshow_fee_kind: d.noshow_fee_kind, noshow_fee_value: val(d.noshow_fee_kind, d.noshow_fee_value), deposit_bp: Math.round(parseFloat(d.deposit_pct || 0) * 100), deposit_due_hours: +d.deposit_due_hours || 24 } : {}) }); }, "Add plan", "Plan added")),
      card("Promo codes", h("p", { class: "muted" }, "A code gives a percentage or a fixed amount off each night. Guests enter it on the booking page; the desk can enter it on a new booking. A code cannot be used with a fixed rate."),
        table(["Code", "Discount", "Rules", "#Used", ""], promos.map((c) => h("tr", {}, h("td", {}, c.code), h("td", {}, c.kind === "percent" ? `${c.value / 100}% off` : `${money(c.value)} off per night`), h("td", { class: "muted" }, [c.stay_from || c.stay_to ? `stays ${c.stay_from ?? "…"} to ${c.stay_to ?? "…"}` : null, c.min_los ? `min ${c.min_los} nights` : null, c.max_uses ? `max ${c.max_uses} uses` : null].filter(Boolean).join(" · ") || "no limits"), h("td", { class: "num" }, c.uses),
          h("td", { class: "actions" }, btn(c.active ? "Turn off" : "Turn on", () => api(`/api/promo-codes/${c.id}/active`, "PUT", { active: !c.active }), null, "alt"))))),
        formOf([F("code", "Code", { req: true, ph: "SPRING10" }), F("kind", "Type", { opts: [["percent", "Percent off"], ["fixed_per_night", "Fixed amount off per night"]] }), F("value", "Percent (e.g. 10) or amount", { t: "number", step: "any", req: true }), F("min_los", "Minimum nights (optional)", { t: "number", min: 1 }), F("max_uses", "Maximum uses (optional)", { t: "number", min: 1 }), F("stay_from", "Valid for stays from (optional)", { t: "date" }), F("stay_to", "Valid for stays until (optional)", { t: "date" })],
          (d) => api("/api/promo-codes", "POST", { code: d.code, kind: d.kind, value: d.kind === "percent" ? Math.round(parseFloat(d.value) * 100) : toMinor(d.value), min_los: d.min_los ? +d.min_los : undefined, max_uses: d.max_uses ? +d.max_uses : undefined, stay_from: d.stay_from || undefined, stay_to: d.stay_to || undefined }), "Add code", "Code added")),
      card("Restrictions", h("p", { class: "muted" }, "Minimum or maximum stay, closed to arrival or departure, or stop sell, for a date range."), table(["Type", "Dates", "Rule", ""], restr.map((r) => h("tr", {}, h("td", {}, tn(r.room_type_id)), h("td", {}, `${r.start_date} → ${r.end_date}`), h("td", {}, [r.min_los ? `min ${r.min_los} nights` : null, r.max_los ? `max ${r.max_los}` : null, r.cta ? "closed to arrival" : null, r.ctd ? "closed to departure" : null, r.stop_sell ? "stop sell" : null].filter(Boolean).join(", ")), h("td", {}, btn("Delete", () => api(`/api/restrictions/${r.id}`, "DELETE"), null, "alt"))))),
        formOf([F("room_type_id", "Room type", { opts: types.map((t) => [t.id, t.name]) }), F("start_date", "From", { t: "date", req: true, v: today() }), F("end_date", "To", { t: "date", req: true, v: addD(today(), 7) }), F("min_los", "Minimum nights", { t: "number", min: 1 }), F("max_los", "Maximum nights", { t: "number", min: 1 }), F("kind", "Also", { opts: [["", "Nothing"], ["cta", "Closed to arrival"], ["ctd", "Closed to departure"], ["stop_sell", "Stop sell"]] })], (d) => api("/api/restrictions", "POST", { room_type_id: +d.room_type_id, start_date: d.start_date, end_date: d.end_date, min_los: d.min_los ? +d.min_los : null, max_los: d.max_los ? +d.max_los : null, cta: d.kind === "cta", ctd: d.kind === "ctd", stop_sell: d.kind === "stop_sell" }), "Add restriction", "Restriction added"))));
    const conns = await api("/api/room-connections");
    const roomSel = (n) => h("select", { name: n, "aria-label": n === "a" ? "First room" : "Second room" }, rooms.map((r) => h("option", { value: r.id }, `${r.number} · ${r.room_type}`)));
    const a = roomSel("a"), b = roomSel("b");
    out.append(h("div", { class: "grid" },
      card("Room features", h("p", { class: "muted" }, "Tags such as sea_view, king, twin, accessible, quiet, high_floor, smoking. Guests can ask for them on a booking and auto-assign uses them. Separate with commas."),
        table(["Room", "Type", "Features", ""], rooms.map((r) => { const inp = h("input", { value: r.features ?? "", "aria-label": `Features of room ${r.number}`, maxlength: 200 }); return h("tr", {}, h("td", {}, r.number), h("td", {}, r.room_type), h("td", {}, inp), h("td", {}, btn("Save", () => api(`/api/rooms/${r.id}/features`, "PUT", { features: inp.value }), "Saved", "alt"))); }))),
      card("Connecting rooms", h("p", { class: "muted" }, "Rooms with a connecting door, for families and groups. Guests who ask for \"connecting\" are placed in one of these first."),
        table(["Room", "Connects to", ""], conns.map((c) => h("tr", {}, h("td", {}, c.a), h("td", {}, c.b), h("td", {}, btn("Remove", () => api("/api/room-connections/remove", "POST", { a: c.a_id, b: c.b_id }), "Removed", "alt"))))),
        h("form", { onsubmit: act(async () => api("/api/room-connections", "POST", { a: +a.value, b: +b.value }), "Connected") }, h("div", { class: "row" }, field("Room", a, null), field("connects to", b, null)), h("p", {}, h("button", { class: "btn", type: "submit" }, "Connect"))))));
    const los = await api("/api/los-tiers");
    const occSel = h("select", { "aria-label": "Room type" }, types.map((t) => h("option", { value: t.id }, t.name)));
    out.append(h("div", { class: "grid" },
      card("Extra guests", h("p", { class: "muted" }, "How many adults a rate includes, and what each extra adult or child costs per night. Leave included adults at 0 to ignore the number of guests. Extras are not discounted by length-of-stay tiers."),
        table(["Room type", "#Adults included", "#Children included", "#Extra adult", "#Extra child"], types.map((t) => h("tr", {}, h("td", {}, t.name), h("td", { class: "num" }, t.included_adults), h("td", { class: "num" }, t.included_children), h("td", { class: "num" }, money(t.extra_adult_rate)), h("td", { class: "num" }, money(t.extra_child_rate))))),
        h("form", { onsubmit: act(async (e) => { const d = fd(e); await api(`/api/room-types/${occSel.value}`, "PATCH", { included_adults: +d.included_adults || 0, included_children: +d.included_children || 0, extra_adult_rate: toMinor(d.extra_adult_rate || "0"), extra_child_rate: toMinor(d.extra_child_rate || "0") }); }, "Saved") },
          h("div", { class: "row" }, field("Room type", occSel, null), F("included_adults", "Adults included", { t: "number", min: 0, v: 0 }), F("included_children", "Children included", { t: "number", min: 0, v: 0 }), F("extra_adult_rate", "Extra adult per night", { t: "number", step: "any", min: 0, v: 0 }), F("extra_child_rate", "Extra child per night", { t: "number", step: "any", min: 0, v: 0 })), h("p", {}, h("button", { class: "btn", type: "submit" }, "Save for this room type")))),
      card("Length-of-stay discounts", h("p", { class: "muted" }, "A longer stay gets a lower nightly rate. The longest matching tier applies; a tier for one room type beats a general one."),
        table(["Room type", "From (nights)", "Discount", ""], los.map((l) => h("tr", {}, h("td", {}, l.room_type ?? "All"), h("td", {}, l.min_nights), h("td", {}, `${l.pct_bp / 100}%`), h("td", {}, btn("Remove", () => api("/api/los-tiers/remove", "POST", { id: l.id }), "Removed", "alt"))))),
        formOf([F("room_type_id", "Room type", { opts: [["", "All room types"], ...types.map((t) => [t.id, t.name])] }), F("min_nights", "From nights", { t: "number", min: 2, req: true, v: 3 }), F("pct", "Discount percent", { t: "number", step: "any", min: 0.01, max: 100, req: true })],
          (d) => api("/api/los-tiers", "POST", { room_type_id: d.room_type_id ? +d.room_type_id : undefined, min_nights: +d.min_nights, pct_bp: Math.round(parseFloat(d.pct) * 100) }), "Add tier", "Tier saved"))));
    const tiers = await api("/api/fee-tiers");
    out.append(h("div", { class: "grid" }, card("Early check-in and late check-out fees", h("p", { class: "muted" }, "Standard times, then fee tiers. Arriving before a tier time costs that tier (the earliest tier after the arrival time applies); leaving after a tier time costs that tier (the latest tier before the departure time applies). A percentage is of the night's rate. The desk can charge or waive each fee with a reason."),
      formOf([F("checkin_time", "Standard check-in time", { v: st.checkin_time || "14:00" }), F("checkout_time", "Standard check-out time", { v: st.checkout_time || "12:00" })], (d) => api("/api/settings", "PUT", { checkin_time: d.checkin_time, checkout_time: d.checkout_time }), "Save times", "Saved"),
      table(["When", "Time", "Fee", ""], tiers.map((t) => h("tr", {}, h("td", {}, t.kind === "early_checkin" ? "Arriving before" : "Leaving after"), h("td", {}, t.time), h("td", {}, t.fee_kind === "percent" ? `${t.value / 100}% of the night` : money(t.value)), h("td", {}, btn("Remove", () => api("/api/fee-tiers/remove", "POST", { kind: t.kind, time: t.time }), "Removed", "alt"))))),
      formOf([F("kind", "Applies to", { opts: [["early_checkin", "Early check-in"], ["late_checkout", "Late check-out"]] }), F("time", "Time (24 h)", { req: true, ph: "12:00" }), F("fee_kind", "Fee is", { opts: [["percent", "A percentage of the night"], ["fixed", "A fixed amount"]] }), F("value", "Percent or amount", { t: "number", step: "any", min: 0, req: true })],
        (d) => api("/api/fee-tiers", "POST", { kind: d.kind, time: d.time, fee_kind: d.fee_kind, value: d.fee_kind === "percent" ? Math.round(parseFloat(d.value) * 100) : toMinor(d.value) }), "Add tier", "Tier saved"))));
    const [pkgs] = await Promise.all([api("/api/packages")]);
    const planSel = h("select", { "aria-label": "Rate plan" }, plans.map((p) => h("option", { value: p.id }, `${p.code} · ${p.name}`)));
    const pkSel = h("select", { "aria-label": "Package" }, pkgs.filter((p) => p.active).map((p) => h("option", { value: p.id }, p.name)));
    const pmode = h("select", { "aria-label": "How it is charged" }, [["included", "Included in the rate"], ["extra", "Extra"]].map(([v, t]) => h("option", { value: v }, t)));
    const inclusions = (await Promise.all(plans.map(async (p) => (await api(`/api/rate-plans/${p.id}/packages`)).map((x) => ({ ...x, plan: p }))))).flat();
    out.append(h("div", { class: "grid" },
      card("Packages and meal plans", h("p", { class: "muted" }, "Breakfast, parking, transfers. A package can be included in a rate plan (it is carved out of the nightly rate and taxed by its own department) or added as an extra. The night audit posts them."),
        table(["Code", "Name", "Department", "#Price", "Basis", "Booking page", ""], pkgs.map((p) => h("tr", {}, h("td", {}, p.code), h("td", {}, p.name), h("td", {}, p.dept), h("td", { class: "num" }, money(p.price)), h("td", {}, PER_LABEL[p.per]), h("td", {}, p.active ? btn(p.online ? "Offered · turn off" : "Not offered · offer", () => api(`/api/packages/${p.id}/online`, "POST", { online: !p.online }), null, "alt") : ""), h("td", {}, p.active ? btn("Retire", () => api(`/api/packages/${p.id}/deactivate`, "POST"), "Retired", "alt") : pill("retired"))))),
        formOf([F("code", "Code", { req: true, ph: "BKFST" }), F("name", "Name", { req: true }), F("dept", "Department", { opts: [["restaurant", "Restaurant"], ["transport", "Transport"], ["other", "Other"], ["laundry", "Laundry"]] }), F("price", "Price", { t: "number", step: "any", min: 0, req: true }), F("per", "Basis", { opts: Object.entries(PER_LABEL) })],
          (d) => api("/api/packages", "POST", { code: d.code, name: d.name, dept: d.dept, price: toMinor(d.price), per: d.per }), "Add package", "Package added")),
      card("Rate plan inclusions", h("p", { class: "muted" }, "Packages copied onto every new booking made on a rate plan. Existing bookings keep what they have."),
        table(["Rate plan", "Package", "Charged", ""], inclusions.map((x) => h("tr", {}, h("td", {}, x.plan.code), h("td", {}, x.name), h("td", {}, x.mode === "included" ? "included" : "extra"), h("td", {}, btn("Remove", () => api(`/api/rate-plans/${x.plan.id}/packages`, "PUT", { package_id: x.id, mode: null }), "Removed", "alt"))))),
        plans.length && pkgs.some((p) => p.active) ? h("form", { onsubmit: act(async () => api(`/api/rate-plans/${planSel.value}/packages`, "PUT", { package_id: +pkSel.value, mode: pmode.value }), "Saved") }, h("div", { class: "row" }, field("Rate plan", planSel, null), field("Package", pkSel, null), field("Charged", pmode, null)), h("p", {}, h("button", { class: "btn", type: "submit" }, "Add to plan"))) : h("p", { class: "muted" }, "Add a rate plan and a package first."))));
  } else if (which === "menu") {
    const menu = await api("/api/menu");
    out.append(h("div", { class: "grid" }, card("Menu", table(["Category", "Item", "#Price", "Station", ""], menu.items.map((m) => h("tr", {}, h("td", {}, m.category), h("td", {}, m.name), h("td", { class: "num" }, money(m.price)), h("td", {}, m.station), h("td", { class: "actions" }, btn("Option", async () => { await api(`/api/menu/${m.id}/modifiers`, "POST", { name: await ask("Option name (e.g. Extra cheese)"), price: toMinor(await ask("Extra price", "0")) }); }, "Option added", "alt"), btn("Hide", () => api(`/api/menu/${m.id}`, "PATCH", { active: false }), null, "alt"))))),
      formOf([F("category", "Category", { req: true }), F("name", "Item", { req: true }), F("price", "Price", { t: "number", step: "any", req: true }), F("station", "Prepared at", { opts: [["kitchen", "Kitchen"], ["bar", "Bar"], ["dessert", "Dessert"]] })], async (d) => { const r = await api("/api/menu", "POST", { category: d.category, name: d.name, price: toMinor(d.price) }); await api(`/api/menu/${r.id}`, "PATCH", { station: d.station }); }, "Add item", "Menu item added")),
      card("Tables", table(["Table", "Seats"], menu.tables.map((t) => h("tr", {}, h("td", {}, t.name), h("td", {}, t.seats)))), formOf([F("name", "Table name", { req: true }), F("seats", "Seats", { t: "number", v: 2 })], (d) => api("/api/tables", "POST", { name: d.name, seats: +d.seats }), "Add table", "Table added"))));
  } else {
    const [users] = await Promise.all([me.role === "owner" ? api("/api/users") : { users: [], roles: [] }]);
    out.append(card("Your account", h("p", { class: "muted" }, `Signed in as ${me.username} (${me.role.replace("_", " ")}).`),
      formOf([F("current", "Current password", { t: "password", req: true }), F("password", "New password (10+ characters)", { t: "password", req: true, min: 10, ac: "new-password" })], (d) => api("/api/me/password", "POST", d), "Change password", "Password changed"),
      h("p", {}, btn("Set up two-factor sign-in", async () => { const r = await api("/api/me/2fa/setup", "POST"); const code = await ask(`Add this key to an authenticator app (Google Authenticator, Authy, 1Password):\n\n${r.secret}\n\nThen enter the 6-digit code it shows:`); if (!code) throw new Error("Cancelled"); await api("/api/me/2fa/enable", "POST", { code }); }, "Two-factor sign-in is on", "alt"), " ", btn("Turn two-factor off", async () => { await api("/api/me/2fa/disable", "POST", { password: await ask("Your password"), code: await ask("Current 6-digit code") }); }, "Two-factor is off", "alt"))));
    const disp = getDisplay();
    out.append(card("Display on this device", h("p", { class: "muted" }, "Compact fits more rows on a screen. Large text makes everything bigger and every button at least 44 px tall, for tablets and phones. Saved in this browser only."),
      formOf([F("density", "Density", { opts: [["comfortable", "Comfortable"], ["compact", "Compact"]], v: disp.density }), F("large", "Text size", { opts: [["0", "Normal"], ["1", "Large"]], v: disp.large ? "1" : "0" })],
        async (d) => { localStorage.setItem("hotel_display", JSON.stringify({ density: d.density, large: d.large === "1" })); applyDisplay(); }, "Apply", "Display updated")));
    const sessions = await api("/api/me/sessions");
    const rel = (iso) => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
    out.append(card("Where you are signed in", h("p", { class: "muted" }, "If you do not recognise a device, sign out everywhere and change your password."),
      table(["Device", "Address", "Signed in", "Last active", ""], sessions.map((x) => h("tr", {}, h("td", {}, x.device, x.current ? " " : null, x.current ? h("span", { class: "pill ok" }, "this device") : null), h("td", {}, x.ip || "unknown"), h("td", {}, rel(x.signed_in_at)), h("td", {}, rel(x.last_seen_at)),
        h("td", { class: "actions" }, x.current ? null : btn("Sign out", async () => { await api(`/api/me/sessions/${x.id}`, "DELETE"); }, "Signed out"))))),
      h("p", {}, btn("Sign out everywhere", async () => { if (!(await yes("Every device, including this one, will be signed out.", { label: "Sign out everywhere", danger: true, title: "Sign out everywhere" }))) throw new Error("Cancelled"); await api("/api/me/sessions/revoke-all", "POST"); location.reload(); return STAY; }, null, "alt")),
      formOf([F("email", "Email for new-device alerts (optional)", { t: "email", v: me.email ?? "" })], (d) => api("/api/me/email", "POST", d), "Save email", "Email saved")));
    if (me.role === "owner") {
      out.append(card("Staff accounts", table(["User", "Name", "Role", "Active", ""], users.users.map((u) => h("tr", {}, h("td", {}, u.username), h("td", {}, u.name), h("td", {}, u.role_name ?? u.role.replace("_", " ")), h("td", {}, u.active ? "yes" : "no"),
        h("td", { class: "actions" }, btn("Change role", async () => { const opts = [...users.roles.map((r) => [r, r.replace("_", " ")]), ...users.custom_roles.map((r) => ["c" + r.id, r.name])]; const v = await formDialog({ title: `Role for ${u.username}`, fields: [{ name: "role", label: "Role", options: opts, value: u.role_id ? "c" + u.role_id : u.role }], submit: "Save" }); if (!v) throw new Error("Cancelled"); await api(`/api/users/${u.id}`, "PATCH", v.role.startsWith("c") ? { role_id: +v.role.slice(1) } : { role: v.role }); }, "Role changed", "alt"), " ", btn("Reset password", async () => { const r = await api(`/api/users/${u.id}/reset-password`, "POST"); await noticeDialog("Temporary password", "Shown once. Give it to the user; they must change it at first sign-in.", r.temporary_password); return STAY; }, null, "alt"), btn(u.active ? "Deactivate" : "Activate", () => api(`/api/users/${u.id}`, "PATCH", { active: !u.active }), null, "alt"))))),
        formOf([F("username", "Username", { req: true, ph: "lowercase, no spaces" }), F("name", "Full name", { req: true }), F("role", "Role", { opts: users.roles.map((r) => [r, r.replace("_", " ")]) }), F("password", "Temporary password (10+ characters)", { t: "password", req: true, min: 10, ac: "new-password" })], (d) => api("/api/users", "POST", d), "Create account", "Account created")));
      const rl = await api("/api/roles");
      const editRole = async (r) => {
        const groups = [...new Set(rl.permissions.map((p) => p.group))];
        const v = await formDialog({ title: r ? `Edit role: ${r.name}` : "New role", wide: true, intro: "Tick what people in this role may do. Nothing else is allowed. The owner role cannot be copied.",
          fields: [{ name: "name", label: "Role name", value: r?.name ?? "", required: true }, { name: "base_role", label: "Closest built-in role (limits fixed-role checks)", options: rl.builtin.filter((b) => b.name !== "owner").map((b) => [b.name, b.name.replace("_", " ")]), value: r?.base_role ?? "front_desk" },
            ...rl.permissions.map((p) => ({ name: "p:" + p.key, label: `${p.group}: ${p.label}`, check: true, value: r ? r.permissions.includes(p.key) : false }))], submit: r ? "Save role" : "Create role" });
        if (!v) throw new Error("Cancelled");
        const body = { name: v.name, base_role: v.base_role, permissions: rl.permissions.map((p) => p.key).filter((k) => v["p:" + k]) };
        await api(r ? `/api/roles/${r.id}` : "/api/roles", r ? "PUT" : "POST", body);
      };
      out.append(card("Custom roles", h("p", { class: "muted" }, "Make a role that fits your team, for example a night auditor or a cashier-only role. Assign it from the staff list above."),
        rl.roles.length ? table(["Role", "People", "Permissions", ""], rl.roles.map((r) => h("tr", {}, h("td", {}, r.name), h("td", { class: "num" }, r.users), h("td", {}, r.permissions.length + " of " + rl.permissions.length),
          h("td", { class: "actions" }, btn("Edit", () => editRole(r), "Role saved", "alt"), " ", btn("Delete", async () => { if (!await yes(`Delete the role "${r.name}"?`, { danger: true, label: "Delete" })) throw new Error("Cancelled"); await api(`/api/roles/${r.id}`, "DELETE"); }, "Role deleted", "alt"))))) : h("p", { class: "muted" }, "No custom roles yet."),
        h("p", {}, btn("New role", () => editRole(null), "Role created"))));
      const al = await api("/api/audit-log?limit=30");
      out.append(card("Recent activity", table(["When", "Who", "Action", "Detail"], al.map((a) => h("tr", {}, h("td", {}, a.ts.slice(0, 16).replace("T", " ")), h("td", {}, a.username ?? "system"), h("td", {}, a.action), h("td", {}, (a.detail ?? "").slice(0, 80)))))));
    }
  }
  return out;
}

const VIEWS = { home: () => dashboardView(ctx), desk: deskView, calendar: () => tapeView(ctx), groups: () => groupsView(ctx), guests: guestsView, rooms: roomsView, restaurant: restaurantView, accounts: accountsView, staff: staffView, reports: reportsView, channels: channelsView, setup: setupView };

/* ---------- shared actions for the dashboard, calendar and search ---------- */
const go = (t, s2) => { tab = t; sub = s2 ? { [t]: s2 } : {}; sessionStorage.setItem("tab", t); render(); };
async function openStay(id) { tab = "desk"; sessionStorage.setItem("tab", "desk"); await render(); await folioDialog(await api(`/api/reservations/${id}`)); }
async function newBooking(pre = {}) {
  const types = await api("/api/room-types");
  const accts = await api("/api/accounts").catch(() => []);
  const t0 = pre.room_type_id ?? types[0]?.id;
  const ci = pre.check_in ?? today();
  const v = await formDialog({ title: pre.room_number ? `New booking, room ${pre.room_number}` : "New booking", wide: true,
    fields: [{ name: "guest_name", label: "Guest name", required: true }, { name: "phone", label: "Phone (with country code)", type: "tel", half: true }, { name: "email", label: "Email", type: "email", half: true },
      { name: "check_in", label: "Check-in", type: "date", value: ci, min: today(), required: true, half: true }, { name: "check_out", label: "Check-out", type: "date", value: addD(ci, 1), required: true, half: true },
      { name: "room_type_id", label: "Room type", required: true, options: types.map((t) => [t.id, `${t.name} (${money(t.base_rate)})`]), value: t0, half: true }, { name: "adults", label: "Adults", type: "number", min: 1, value: 1, half: true },
      ...(accts.length ? [{ name: "account_id", label: "Company or agent", options: [["", "None"], ...accts.map((a) => [a.id, a.name])] }] : []),
      { name: "prefs", label: "Room preferences (optional)", placeholder: "sea_view, quiet, accessible", half: true }, { name: "promo_code", label: "Promo code (optional)", half: true }, { name: "deposit", label: "Advance payment (optional)", type: "number", step: "any", min: 0, half: true }, { name: "method", label: "Paid by", options: [["cash", "Cash"], ["card", "Card"], ["upi", "UPI / wallet"], ["bank", "Bank transfer"]], half: true }],
    submit: "Create booking", validate: (x) => (x.check_out <= x.check_in ? "Check-out must be after check-in" : null) });
  if (!v) return;
  try {
    const r = await api("/api/reservations", "POST", { guest_name: v.guest_name, phone: v.phone, email: v.email, check_in: v.check_in, check_out: v.check_out, room_type_id: +v.room_type_id, adults: +v.adults || 1, prefs: v.prefs || undefined, promo_code: v.promo_code || undefined, account_id: v.account_id ? +v.account_id : null });
    if (v.deposit) await api(`/api/folios/${r.folio_id}/payments`, "POST", { method: v.method, amount: toMinor(v.deposit) });
    if (pre.room_id && +v.room_type_id === pre.room_type_id) await api(`/api/reservations/${r.id}/assign-room`, "POST", { room_id: pre.room_id }).catch((e) => toast(`Booked ${r.code}, but the room could not be held: ${e.message}`, true));
    toast(`Booked ${r.code}`); await render();
  } catch (err) { toast(err.message, true); }
}
function openSearch() {
  palette({
    search: (q) => api(`/api/search?q=${encodeURIComponent(q)}`),
    groups: (r) => [...r.reservations.map((x) => ({ kind: "Booking", title: `${x.guest}`, sub: `${x.code} · ${x.status.replace("_", " ")} · ${x.check_in} → ${x.check_out}${x.room ? " · room " + x.room : ""}`, res: x.id })),
      ...r.guests.map((x) => ({ kind: "Guest", title: x.name, sub: [x.phone, x.email, x.company].filter(Boolean).join(" · "), guest: x.name })),
      ...r.rooms.map((x) => ({ kind: "Room", title: `Room ${x.number}`, sub: x.type, room: true }))],
    onPick: (it) => { if (it.res) openStay(it.res); else if (it.guest) { sub.q = it.guest; go("guests"); } else go("rooms"); },
  });
}
/** The bottom tab bar on phones/tablets scrolls sideways; this lists every section in one place. */
function openSections() {
  const allowed = me.perms ? tabsForPerms(me) : ROLE_TABS[me.role];
  const groups = [...new Set(TABS.filter((t) => allowed.includes(t[0])).map((t) => t[3]))];
  const { close } = sheet("All sections", groups.map((g) => [
    h("p", { class: "sec-group" }, g),
    h("div", { class: "sec-list" }, TABS.filter((t) => allowed.includes(t[0]) && t[3] === g).map(([id, label, ic]) =>
      h("button", { type: "button", class: "sec-item" + (id === tab ? " current" : ""), onclick: () => { close(); tab = id; sub = {}; sessionStorage.setItem("tab", id); render(); } }, icon(ic), label))),
  ]));
}
/** Empty Arrivals/Departures cards get a useful one-line next step; the dashboard data itself is not touched. */
function dashboardNextSteps(root) {
  const desk = can(me, "stays");
  const arrivals = root.querySelector("#arrivals .empty");
  if (arrivals) arrivals.textContent = /checked in/.test(arrivals.textContent)
    ? "Everyone expected today has checked in." + (desk ? " Open Front desk for the full reservation list." : "")
    : desk ? "No arrivals today. Press n or use New booking to add a reservation."
    : "No arrivals today. New bookings appear here once the front desk makes them.";
  const departures = root.querySelector("#departures .empty");
  if (departures) departures.textContent = /done/.test(departures.textContent)
    ? "All departures are done." + (desk ? " Open Front desk to settle any open folios." : "")
    : desk ? "No departures today. Check the Calendar for upcoming check-outs." : "No departures today.";
}
const ctx = { api, h, money, toMinor, major, masterFolio: (g) => folioDialog({ id: 0, code: g.code, guest_name: `${g.name} (master bill)`, folios: [{ id: g.master_folio_id }], status: "group", account_id: g.account_id }), checkIn: (id, o) => checkInFlow(ctx, id, o), checkOut: (id, o) => checkOutFlow(ctx, id, o), today, act, toast, can: (p) => can(me, p), go, openStay, newBooking, changeDates, openSearch, render: () => render(), STAY };
document.addEventListener("keydown", (e) => {
  if (!me || document.querySelector("dialog[open]")) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
  if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) { e.preventDefault(); openSearch(); }
  else if (e.key === "n" && !typing && !e.metaKey && !e.ctrlKey && can(me, "stays")) { e.preventDefault(); newBooking(); }
});

const TAB_PERM = { home: null, desk: "stays", calendar: "stays.read", groups: "stays.read", guests: "guests.read", rooms: "hk", restaurant: "restaurant.read", accounts: "accounts.read", staff: "payroll", reports: "reports", channels: "channels", setup: "setup" };
const tabsForPerms = (u) => TABS.map((t) => t[0]).filter((k) => !TAB_PERM[k] || can(u, TAB_PERM[k]));
const PERM = { owner: ["*"], manager: ["stays", "folio"], front_desk: ["stays", "folio", "guests", "messages", "ops"], housekeeping: ["ops"], restaurant: [], accountant: [] };
function can(who, perm) { const role = typeof who === "string" ? who : who?.role; const set = (typeof who === "object" && Array.isArray(who?.perms) ? who.perms : PERM[role]) ?? []; return set.includes("*") || set.includes(perm) || set.includes(perm.split(".")[0]); }

async function render() {
  if (!me) { try { const r = await api("/api/me"); me = r.user; info = r; } catch { /* signed out */ } }
  if (!me) { $app.replaceChildren(loginView()); return; }
  info = await api("/api/me").catch(() => info);
  if (me.must_change_password) { $app.replaceChildren(forcePasswordView()); return; }
  const allowed = me.perms ? tabsForPerms(me) : ROLE_TABS[me.role];
  if (!allowed.includes(tab)) tab = allowed[0];
  const scroll = window.scrollY;
  const main = h("main", { id: "main", tabindex: "-1" }, h("div", { class: "skeleton", "aria-hidden": "true" }, h("i"), h("i"), h("i")));
  const groups = [...new Set(TABS.filter((t) => allowed.includes(t[0])).map((t) => t[3]))];
  const side = h("aside", { class: "side" }, h("div", { class: "brand" }, h("b", {}, info.hotel_name), h("small", {}, "StayRetto")),
    h("nav", { class: "tabs", "aria-label": "Sections" }, groups.map((g) => [h("p", { class: "grp" }, g), TABS.filter((t) => allowed.includes(t[0]) && t[3] === g).map(([id, label, ic]) => h("button", { type: "button", "aria-current": id === tab ? "page" : null, title: label, onclick: () => { tab = id; sub = {}; sessionStorage.setItem("tab", id); render(); } }, icon(ic), label))])),
    h("button", { class: "sections-btn", type: "button", onclick: openSections }, "Sections"),
    h("div", { class: "who" }, h("span", {}, me.name), h("small", {}, me.role.replace("_", " ")), h("button", { class: "linkbtn", type: "button", onclick: async () => { await api("/api/logout", "POST"); me = null; render(); } }, "Sign out")));
  const top = h("header", { class: "top" }, h("button", { class: "searchbtn", type: "button", onclick: openSearch, "aria-label": "Search guests, bookings and rooms" }, icon("search", 16), h("span", {}, "Search guests, bookings, rooms"), h("kbd", {}, "/")),
    h("span", { class: "meta" }, h("span", { class: "chip-date" }, info.business_date), can(me, "stays") ? h("button", { class: "btn sm", type: "button", onclick: () => newBooking() }, icon("plus", 14), " New booking") : null));
  $app.replaceChildren(h("div", { class: "shell" }, side, h("div", { class: "content" }, top, main)));
  try { main.replaceChildren(await VIEWS[tab]()); if (tab === "home") dashboardNextSteps(main); } catch (err) { main.replaceChildren(h("p", { role: "alert", class: "err" }, err.message)); }
  window.scrollTo(0, scroll);
}
render();
