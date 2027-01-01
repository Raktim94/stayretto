// Calendar (tape chart): rooms down the side, dates across. Click a bar for the booking, click an empty day to book,
// drag an unarrived booking onto another room of the same type to hold that room for the guest.
import { h, icon, sheet, confirmDialog } from "./ui.js";

let from = null, days = 14, drag = null;

const addDays = (s, n) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const idx = (d0, d) => Math.round((Date.parse(d + "T00:00:00Z") - Date.parse(d0 + "T00:00:00Z")) / 864e5);
const dayLabel = (d) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { weekday: "short", timeZone: "UTC" });
const monthLabel = (d) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });

export async function tapeView(c) {
  from ??= c.today();
  const t = await c.api(`/api/tape?from=${from}&days=${days}`);
  const out = h("div", { class: "tapewrap" });
  const go = (f, d = days) => { from = f; days = d; c.render(); };

  out.append(h("div", { class: "dash-head" }, h("div", {}, h("h2", {}, "Calendar"), h("p", { class: "muted" }, "Rooms by date. Drag a booking onto another room to hold it.")),
    h("div", { class: "actions" },
      h("button", { class: "icon-btn", type: "button", "aria-label": "Earlier", onclick: () => go(addDays(from, -Math.ceil(days / 2))) }, icon("left")),
      h("button", { class: "btn alt sm", type: "button", onclick: () => go(c.today()) }, "Today"),
      h("button", { class: "icon-btn", type: "button", "aria-label": "Later", onclick: () => go(addDays(from, Math.ceil(days / 2))) }, icon("right")),
      h("input", { type: "date", value: from, "aria-label": "Jump to date", onchange: (e) => e.target.value && go(e.target.value) }),
      h("select", { "aria-label": "Days shown", onchange: (e) => go(from, +e.target.value) }, [7, 14, 21, 30].map((n) => h("option", { value: n, selected: n === days }, `${n} days`))),
      c.can("stays") ? h("button", { class: "btn alt", type: "button", onclick: autoAssign }, "Auto-assign rooms") : null,
      c.can("stays") ? h("button", { class: "btn", type: "button", onclick: () => c.newBooking({ check_in: from }) }, icon("plus", 16), " New booking") : null)));

  async function autoAssign() {
    try {
      const range = { from: from < c.today() ? c.today() : from, to: addDays(from < c.today() ? c.today() : from, days - 1) };
      const pre = await c.api("/api/auto-assign", "POST", { ...range, dry_run: true });
      if (!pre.assigned.length && !pre.unassigned.length) return c.toast("Every booking in this view already has a room");
      const lines = [...pre.assigned.map((a) => `${a.guest} → room ${a.room}${a.missed.length ? ` (no ${a.missed.join(", ")})` : ""}`), ...pre.unassigned.map((u) => `${u.guest}: ${u.reason}`)];
      if (!pre.assigned.length) return c.toast(lines.join(" · "), true);
      if (!(await confirmDialog(`${pre.assigned.length} booking${pre.assigned.length === 1 ? "" : "s"} will get a room, matching preferences first:\n\n${lines.join("\n")}`, { label: "Assign rooms", title: "Auto-assign rooms" }))) return;
      const done = await c.api("/api/auto-assign", "POST", range);
      c.toast(`${done.assigned.length} room${done.assigned.length === 1 ? "" : "s"} assigned${done.unassigned.length ? `, ${done.unassigned.length} could not be placed` : ""}`); await c.render();
    } catch (err) { c.toast(err.message, true); }
  }

  const grid = h("div", { class: "tape" });
  grid.style.setProperty("--days", String(t.days));

  // header
  const head = h("div", { class: "trow thead" }, h("div", { class: "tlabel" }, monthLabel(t.dates[0])),
    h("div", { class: "tcells" }, t.dates.map((d) => h("div", { class: "tday" + (d === t.today ? " today" : "") + ([0, 6].includes(new Date(d + "T00:00:00Z").getUTCDay()) ? " wknd" : "") }, h("small", {}, dayLabel(d)), h("b", {}, d.slice(8))))));
  grid.append(head);

  const barEl = (s, laneStyle) => {
    const a = Math.max(0, idx(t.dates[0], s.check_in)), b = Math.min(t.days, idx(t.dates[0], s.check_out));
    const el = h("button", { type: "button", class: `tbar st-${s.status}` + (s.check_in < t.dates[0] ? " cut-l" : "") + (s.check_out > t.to ? " cut-r" : "") + (s.vip ? " vip" : ""),
      draggable: s.status === "reserved" ? "true" : null, title: `${s.guest} · ${s.code}\n${s.check_in} → ${s.check_out} (${s.nights} night${s.nights === 1 ? "" : "s"})${s.source && s.source !== "direct" ? "\n" + s.source : ""}${s.prefs ? "\nWants: " + s.prefs.split(",").join(", ") : ""}`,
      "aria-label": `${s.guest}, ${s.code}, ${s.check_in} to ${s.check_out}, ${s.status.replace("_", " ")}`,
      onclick: (e) => { e.stopPropagation(); stayPanel(c, s); },
      ondragstart: (e) => { drag = s; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(s.id)); el.classList.add("dragging"); },
      ondragend: () => { drag = null; el.classList.remove("dragging"); grid.querySelectorAll(".dropok,.dropno").forEach((x) => x.classList.remove("dropok", "dropno")); } },
      h("span", { class: "tname" }, s.guest), h("small", {}, `${s.pax}p`));
    if (c.can("stays") && s.check_out <= t.to) el.append(extendHandle(s, el));
    el.style.gridColumn = `${a + 1} / ${b + 1}`; if (laneStyle != null) el.style.gridRow = String(laneStyle + 1);
    return el;
  };

  // drag the right edge of a bar to extend or shorten the stay by whole nights (keyboard: focus the bar, open it, Change dates)
  const extendHandle = (s, el) => {
    const handle = h("span", { class: "thandle", role: "presentation", title: "Drag to extend or shorten" });
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      const cells = el.parentElement, cell = cells.getBoundingClientRect().width / t.days, x0 = e.clientX, wasDraggable = el.draggable;
      el.draggable = false; handle.setPointerCapture(e.pointerId); el.classList.add("resizing");
      let delta = 0;
      handle.onpointermove = (ev) => { delta = Math.round((ev.clientX - x0) / cell); const end = Math.max(1, idx(t.dates[0], s.check_out) + delta - idx(t.dates[0], s.check_in)); el.style.gridColumn = `${Math.max(0, idx(t.dates[0], s.check_in)) + 1} / span ${end}`; };
      handle.onpointerup = async (ev) => {
        handle.onpointermove = handle.onpointerup = null; handle.releasePointerCapture(ev.pointerId); el.classList.remove("resizing"); el.draggable = wasDraggable;
        if (delta === 0) return;
        const co = addDays(s.check_out, delta);
        try {
          const r = await c.api(`/api/reservations/${s.id}`, "PATCH", { check_out: co });
          c.toast(`${s.guest} now leaves ${co}${r.released?.length ? `. ${r.released.map((x) => x.code).join(", ")} lost the room and needs a new one` : ""}`);
        } catch (err) { c.toast(err.message, true); }
        await c.render();
      };
    });
    handle.addEventListener("click", (e) => e.stopPropagation());
    return handle;
  };

  const rowDrop = (row, typeId, roomId) => {
    row.addEventListener("dragover", (e) => { if (!drag) return; const ok = drag.status === "reserved" && drag.room_type_id === typeId; e.preventDefault(); row.classList.add(ok ? "dropok" : "dropno"); });
    row.addEventListener("dragleave", () => row.classList.remove("dropok", "dropno"));
    row.addEventListener("drop", async (e) => {
      e.preventDefault(); row.classList.remove("dropok", "dropno");
      const s = drag; drag = null; if (!s) return;
      if (s.room_type_id !== typeId) { c.toast("That room is a different room type. Change the booking's room type first.", true); return; }
      try { await c.api(`/api/reservations/${s.id}/assign-room`, "POST", { room_id: roomId }); c.toast(roomId ? `${s.guest} will have room ${row.dataset.room}` : `${s.guest} released from the room`); await c.render(); } catch (err) { c.toast(err.message, true); }
    });
  };

  // one block per room type: availability line, unassigned bookings, rooms
  for (const ty of t.types) {
    const rooms = t.rooms.filter((r) => r.room_type_id === ty.id);
    if (!rooms.length) continue;
    const head2 = h("div", { class: "trow ttype" }, h("div", { class: "tlabel" }, h("b", {}, ty.name), h("small", { class: "muted" }, `${ty.rooms} room${ty.rooms === 1 ? "" : "s"}`)),
      h("div", { class: "tcells avail" }, ty.availability.map((n, i) => h("div", { class: "tav" + (n < 0 ? " over" : n === 0 ? " zero" : ""), title: `${t.dates[i]}: ${n} left to sell` }, String(n)))));
    grid.append(head2);

    const un = t.unassigned.find((u) => u.room_type_id === ty.id);
    if (un) {
      // pack bookings without a room into lanes so overlaps stay readable
      const lanes = [];
      for (const s of un.stays) { let l = lanes.findIndex((end) => end <= s.check_in); if (l < 0) { l = lanes.length; lanes.push(""); } lanes[l] = s.check_out; s.__lane = l; }
      const cells = h("div", { class: "tcells lanes" }, un.stays.map((s) => barEl(s, s.__lane)));
      cells.style.gridTemplateRows = `repeat(${Math.max(lanes.length, 1)}, 26px)`;
      const row = h("div", { class: "trow unassigned" }, h("div", { class: "tlabel" }, h("small", {}, "No room yet"), h("b", {}, un.stays.length)), cells);
      rowDrop(row, ty.id, null); grid.append(row);
    }

    for (const r of rooms) {
      const cells = h("div", { class: "tcells" });
      if (r.ooo) {
        const a = Math.max(0, idx(t.dates[0], r.ooo.from)), b = r.ooo.to ? Math.min(t.days, idx(t.dates[0], r.ooo.to)) : t.days;
        if (b > a) { const o = h("div", { class: "tooo", title: `Out of order${r.ooo.reason ? ": " + r.ooo.reason : ""}` }, h("small", {}, "Out of order")); o.style.gridColumn = `${a + 1} / ${b + 1}`; cells.append(o); }
      }
      for (const s of r.stays) cells.append(barEl(s));
      cells.addEventListener("click", (e) => {
        if (!c.can("stays") || e.target !== cells) return;
        const rect = cells.getBoundingClientRect(), i = Math.min(t.days - 1, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * t.days)));
        const d = t.dates[i];
        if (d < t.today) return c.toast("That date is in the past", true);
        c.newBooking({ room_type_id: ty.id, room_id: r.id, room_number: r.number, check_in: d });
      });
      const label = h("div", { class: "tlabel" }, h("b", {}, r.number), h("span", { class: "hk hk-" + r.hk, title: `Housekeeping: ${r.hk}` }), h("small", { class: "muted" }, r.floor ? `fl ${r.floor}` : ""), r.features ? h("small", { class: "feat", title: r.features.split(",").join(", ") }, r.features.split(",").slice(0, 2).join(" · ")) : null);
      const row = h("div", { class: "trow room", "data-room": r.number }, label, cells);
      rowDrop(row, ty.id, r.id);
      grid.append(row);
    }
  }
  if (t.external.length) out.append(h("p", { class: "muted" }, `${t.external.length} block${t.external.length === 1 ? "" : "s"} from other calendars (iCal) reduce availability above.`));
  const todayCol = idx(t.dates[0], t.today);
  if (todayCol >= 0 && todayCol < t.days) { const m = h("div", { class: "tmark", "aria-hidden": "true" }); m.style.setProperty("--col", String(todayCol)); grid.append(m); }
  out.append(h("div", { class: "tapescroll" }, grid));
  out.append(h("div", { class: "legend tlegend" }, [["st-reserved", "Reserved"], ["st-checked_in", "In house"]].map(([k, l]) => h("span", {}, h("i", { class: "sw " + k }), l)), h("span", {}, h("i", { class: "sw tooo-sw" }), "Out of order"), h("span", {}, h("i", { class: "sw hk-dirty" }), "Dirty"), h("span", { class: "muted" }, "Number under each type = rooms left to sell (red = oversold)")));
  return out;
}

function stayPanel(c, s) {
  const canStays = c.can("stays");
  const eligible = s.status === "reserved" && s.check_in <= c.today();
  const body = h("div", { class: "stay" }, h("p", {}, h("b", {}, s.code), " ", h("span", { class: "pill " + (s.status === "checked_in" ? "ok" : "warn") }, s.status.replace("_", " "))),
    h("dl", { class: "kv" }, h("dt", {}, "Stay"), h("dd", {}, `${s.check_in} → ${s.check_out} (${s.nights} night${s.nights === 1 ? "" : "s"})`), h("dt", {}, "Guests"), h("dd", {}, String(s.pax)), h("dt", {}, "Source"), h("dd", {}, s.source ?? "direct")));
  const actions = h("div", { class: "stack-actions" });
  const sh = sheet(s.guest, body, actions);
  const done = async () => { sh.close(); await c.render(); };
  actions.append(h("button", { class: "btn", type: "button", onclick: () => { sh.close(); c.openStay(s.id); } }, "Open booking and folio"));
  if (canStays && eligible && s.room_id) actions.append(h("button", { class: "btn", type: "button", onclick: c.act(async () => { await c.checkIn(s.id, { roomId: s.room_id }); await done(); }, "Checked in") }, "Check in to held room"));
  if (canStays && s.status === "reserved") actions.append(h("button", { class: "btn alt", type: "button", onclick: async () => { sh.close(); await c.changeDates({ id: s.id, code: s.code, check_in: s.check_in, check_out: s.check_out, status: s.status }); } }, "Change dates"));
  if (canStays && s.status === "checked_in") actions.append(h("button", { class: "btn alt", type: "button", onclick: async () => { sh.close(); await c.changeDates({ id: s.id, code: s.code, check_in: s.check_in, check_out: s.check_out, status: s.status }); } }, "Extend or shorten stay"));
  if (canStays && s.status === "reserved" && s.room_id) actions.append(h("button", { class: "btn alt", type: "button", onclick: c.act(async () => { await c.api(`/api/reservations/${s.id}/assign-room`, "POST", { room_id: null }); await done(); }, "Room released") }, "Release the held room"));
}
