// The home screen: what needs doing right now, by role. All numbers come from GET /api/dashboard.
import { h, icon } from "./ui.js";

const STATE_LABEL = { vacant_clean: "Ready", vacant_dirty: "Dirty", occupied: "In house", occupied_dirty: "In house, to clean", out_of_order: "Out of order" };
const SHORT = { vacant_clean: "R", vacant_dirty: "D", occupied: "I", occupied_dirty: "I", out_of_order: "X" };

export async function dashboardView(c) {
  const d = await c.api("/api/dashboard");
  const { kpis: k } = d;
  const out = h("div", { class: "dash" });
  const longDate = new Date(d.business_date + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  out.append(h("div", { class: "dash-head" }, h("div", {}, h("h2", {}, "Today"), h("p", { class: "muted" }, longDate + " (business date)"))));

  const tile = (label, big, sub, onclick, tone = "") => h("button", { type: "button", class: "kpi tile " + tone, onclick }, h("span", { class: "kl" }, label), h("b", {}, big), h("small", {}, sub));
  const tiles = [
    tile("Occupancy", k.occupancy_pct + "%", `${k.occupied} of ${k.sellable} rooms`, () => c.go("rooms")),
    tile("Arrivals", `${k.arrivals_done}/${k.arrivals_due}`, d.arrivals.length ? `${d.arrivals.length} still to check in` : "All checked in", () => document.getElementById("arrivals")?.scrollIntoView({ behavior: "smooth" }), d.arrivals.length ? "warn" : "ok"),
    tile("Departures", `${k.departures_done}/${k.departures_due}`, d.departures.length ? `${d.departures.length} still in the room` : "All departed", () => document.getElementById("departures")?.scrollIntoView({ behavior: "smooth" }), d.departures.length ? "warn" : "ok"),
    tile("In house", String(k.in_house), `${k.guests_in_house} guest${k.guests_in_house === 1 ? "" : "s"}`, () => c.go("desk")),
    tile("Rooms to clean", String(d.room_counts.vacant_dirty + d.room_counts.occupied_dirty), `${d.room_counts.vacant_clean} ready to sell`, () => c.go("rooms"), d.room_counts.vacant_dirty ? "warn" : ""),
  ];
  if (d.revenue) tiles.push(tile("Charges today", c.money(d.revenue.total), `ADR ${c.money(d.revenue.adr)} · RevPAR ${c.money(d.revenue.revpar)}`, () => c.go("reports")));
  out.append(h("div", { class: "kpis tiles" }, tiles));

  const left = h("div", { class: "col" }), right = h("div", { class: "col" });

  // arrivals
  const vacantClean = d.rooms.filter((r) => r.state === "vacant_clean");
  left.append(h("section", { class: "card", id: "arrivals" }, h("div", { class: "sec-head" }, h("h3", {}, "Arrivals"), h("span", { class: "muted" }, `${d.arrivals.length} waiting`)),
    d.arrivals.length ? h("ul", { class: "worklist" }, d.arrivals.map((a) => arrivalRow(c, a, vacantClean))) : h("p", { class: "empty" }, k.arrivals_due ? "Everyone expected today has checked in." : "No arrivals today.")));

  // departures
  left.append(h("section", { class: "card", id: "departures" }, h("div", { class: "sec-head" }, h("h3", {}, "Departures"), h("span", { class: "muted" }, `${d.departures.length} to go`)),
    d.departures.length ? h("ul", { class: "worklist" }, d.departures.map((x) => departureRow(c, x))) : h("p", { class: "empty" }, k.departures_due ? "All departures are done." : "No departures today.")));

  // alerts
  right.append(h("section", { class: "card" }, h("div", { class: "sec-head" }, h("h3", {}, "Needs attention"), d.alerts.length ? h("span", { class: "pill warn" }, d.alerts.length) : null),
    d.alerts.length ? h("ul", { class: "alerts" }, d.alerts.map((a) => h("li", { class: a.level }, h("button", { type: "button", onclick: () => c.go(a.tab, a.sub) }, icon("alert", 16), h("span", {}, a.text), icon("right", 14)))))
      : h("p", { class: "empty" }, "Nothing needs attention.")));

  // rooms at a glance
  const counts = d.room_counts;
  right.append(h("section", { class: "card" }, h("div", { class: "sec-head" }, h("h3", {}, "Rooms"), h("button", { class: "linkbtn", type: "button", onclick: () => c.go("calendar") }, "Open calendar")),
    h("div", { class: "legend" }, ["vacant_clean", "vacant_dirty", "occupied", "out_of_order"].map((s) => h("span", {}, h("i", { class: "sw rs-" + s }), `${STATE_LABEL[s]} ${s === "occupied" ? counts.occupied + counts.occupied_dirty : counts[s]}`))),
    h("div", { class: "chips" }, d.rooms.map((r) => h("button", { type: "button", class: "rchip rs-" + r.state, title: `${r.number} · ${r.type} · ${STATE_LABEL[r.state]}${r.dnd ? " · do not disturb" : ""}`, "aria-label": `Room ${r.number}, ${STATE_LABEL[r.state]}`, onclick: () => c.go("rooms") },
      h("b", {}, r.number), h("small", {}, SHORT[r.state] + (r.dnd ? " DND" : "")))))));

  // 14-day outlook
  right.append(h("section", { class: "card" }, h("div", { class: "sec-head" }, h("h3", {}, "Next 14 nights"), h("span", { class: "muted" }, "rooms sold")),
    h("div", { class: "outlook", role: "img", "aria-label": "Occupancy for the next 14 nights: " + d.horizon.map((x) => `${x.date} ${x.pct}%`).join(", ") },
      d.horizon.map((x) => { const bar = h("i", { class: x.pct > 100 ? "over" : x.pct >= 90 ? "hot" : "" }); bar.style.height = Math.min(100, Math.max(x.pct, 2)) + "%";
        return h("div", { class: "ol-col", title: `${x.date}: ${x.sold} of ${x.sellable} rooms (${x.pct}%)` }, h("span", { class: "ol-pct" }, x.pct + "%"), h("div", { class: "ol-bar" }, bar),
          h("span", { class: "ol-day" }, new Date(x.date + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "narrow", timeZone: "UTC" })), h("span", { class: "ol-num" }, x.date.slice(8))); }))));

  if (d.revenue?.by_department.length) right.append(h("section", { class: "card" }, h("div", { class: "sec-head" }, h("h3", {}, "Charges today")),
    h("table", { class: "mini" }, h("tbody", {}, d.revenue.by_department.map((x) => h("tr", {}, h("td", {}, x.dept.replaceAll("_", " ")), h("td", { class: "num" }, c.money(x.revenue)))),
      h("tr", { class: "total" }, h("td", {}, "Taken today"), h("td", { class: "num" }, c.money(d.revenue.payments.reduce((a, p) => a + p.total, 0)))))) ));

  out.append(h("div", { class: "dash-grid" }, left, right));
  return out;
}

function arrivalRow(c, a, vacantClean) {
  const options = vacantClean.filter((r) => r.type === a.type);
  const assignedClean = options.find((r) => r.id === a.room_id);
  const select = h("select", { "aria-label": `Room for ${a.guest}` }, options.length ? options.map((r) => h("option", { value: r.id, selected: assignedClean ? r.id === a.room_id : false }, r.number)) : [h("option", { value: "" }, "No clean room")]);
  const note = a.room_id && !assignedClean ? h("small", { class: "warn-text" }, `Held room ${a.room} is not ready`) : null;
  return h("li", { class: "wrow" },
    h("div", { class: "who" }, h("b", {}, a.guest), a.vip ? h("span", { class: "pill ok" }, "VIP") : null, a.flagged ? h("span", { class: "pill bad" }, "Do not book") : null, a.precheckin ? h("span", { class: "pill" }, "Pre-checked in") : null,
      h("small", { class: "muted" }, `${a.code} · ${a.type} · ${a.nights} night${a.nights === 1 ? "" : "s"} · ${a.adults + a.children} guest${a.adults + a.children === 1 ? "" : "s"}${a.source && a.source !== "direct" ? " · " + a.source : ""}`), note,
      a.notes ? h("small", { class: "muted clip" }, a.notes) : null),
    h("div", { class: "right-side" }, a.balance != null ? (a.balance < 0 ? h("span", { class: "pill ok" }, `Paid ${c.money(-a.balance)}`) : null) : null,
      select, h("button", { class: "btn sm", type: "button", disabled: !options.length, onclick: c.act(() => c.checkIn(a.id, { roomId: +select.value || null }), `${a.guest} checked in`) }, "Check in"),
      h("button", { class: "icon-btn", type: "button", "aria-label": `Open ${a.code}`, title: "Open booking", onclick: () => c.openStay(a.id) }, icon("right", 16))));
}

function departureRow(c, x) {
  const owes = x.balance != null && x.balance > 0;
  return h("li", { class: "wrow" },
    h("div", { class: "who" }, h("b", {}, x.guest), x.vip ? h("span", { class: "pill ok" }, "VIP") : null, h("small", { class: "muted" }, `Room ${x.room ?? "—"} · ${x.code} · left ${x.check_out}${x.check_out < c.today() ? " (overdue)" : ""}`)),
    h("div", { class: "right-side" }, x.balance == null ? null : owes ? h("span", { class: "pill bad" }, `Owes ${c.money(x.balance)}`) : x.balance < 0 ? h("span", { class: "pill warn" }, `Refund ${c.money(-x.balance)}`) : h("span", { class: "pill ok" }, "Settled"),
      x.balance === 0 || x.balance == null ? h("button", { class: "btn sm", type: "button", onclick: c.act(() => c.checkOut(x.id), `${x.guest} checked out`) }, "Check out")
        : h("button", { class: "btn sm", type: "button", onclick: () => c.openStay(x.id) }, owes ? "Take payment" : "Open folio"),
      h("button", { class: "icon-btn", type: "button", "aria-label": `Open ${x.code}`, title: "Open booking", onclick: () => c.openStay(x.id) }, icon("right", 16))));
}
