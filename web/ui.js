// Shared UI building blocks for the staff app: DOM helper, icons, accessible dialogs, side sheets,
// sortable/filterable tables and the quick-search palette. Everything is built with textContent (no innerHTML).

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style" && v && typeof v === "object") Object.assign(el.style, v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

const NS = "http://www.w3.org/2000/svg";
export const ICONS = {
  home: "M3 11 12 3l9 8M5 10v10h14V10",
  desk: "M8 4h8v3H8zM6 5H5v16h14V5h-1M9 12h6M9 16h6",
  calendar: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
  users: "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M17 8a2.5 2.5 0 1 1 0 5M17 14c2.5 0 4.5 2 4.5 5",
  rooms: "M6 21V3h12v18M3 21h18M14 12h.01",
  restaurant: "M7 3v8M5 3v5a2 2 0 0 0 4 0V3M7 11v10M17 21V3c-2 1-3 4-3 8h3",
  wallet: "M3 7h17v13H3zM3 7l3-3h12v3M16 13h2",
  staff: "M3 8h18v12H3zM9 8V5h6v3M3 13h18",
  chart: "M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-3",
  plug: "M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3",
  gear: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M21 21l-5-5",
  plus: "M12 5v14M5 12h14",
  left: "M15 5l-7 7 7 7",
  right: "M9 5l7 7-7 7",
  x: "M6 6l12 12M18 6 6 18",
  alert: "M12 3 2 20h20zM12 10v4M12 17h.01",
  check: "M5 12l4 4 10-10",
  out: "M9 4H5v16h4M16 8l4 4-4 4M20 12H9",
};
export function icon(name, size = 18) {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("width", size); s.setAttribute("height", size); s.setAttribute("aria-hidden", "true"); s.setAttribute("class", "icon");
  s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "1.8"); s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS(NS, "path"); p.setAttribute("d", ICONS[name] ?? ICONS.home); s.append(p);
  return s;
}

/* ---------- dialogs ---------- */
function open(dlg) {
  document.body.append(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.showModal();
  return dlg;
}
let fid = 0;
function fieldEl(f) {
  const id = `d${++fid}`;
  const common = { id, name: f.name, required: f.required, placeholder: f.placeholder, min: f.min, max: f.max, step: f.step, maxlength: f.maxlength, readonly: f.readonly, autocomplete: f.autocomplete ?? "off" };
  const input = f.options ? h("select", { id, name: f.name, required: f.required }, f.options.map(([v, t]) => h("option", { value: v, selected: String(v) === String(f.value ?? "") }, t)))
    : f.area ? h("textarea", { ...common, rows: 3 }, f.value ?? "")
    : f.check ? h("input", { id, name: f.name, type: "checkbox", checked: !!f.value })
    : h("input", { ...common, type: f.type ?? "text", value: f.value ?? "" });
  if (f.check) return h("div", { class: "check-row" }, input, h("label", { for: id }, f.label));
  return h("div", { class: "fld" + (f.half ? " half" : "") }, h("label", { for: id }, f.label, f.required ? h("span", { class: "req", "aria-hidden": "true" }, " *") : null), input, f.help ? h("small", { class: "muted" }, f.help) : null);
}

/**
 * Show a form in a modal dialog. Resolves with the values (checkboxes as booleans) or null when cancelled.
 * `validate(values)` may return an error message to keep the dialog open.
 */
export function formDialog({ title, intro = null, fields = [], submit = "Save", danger = false, validate = null, wide = false }) {
  return new Promise((resolve) => {
    const err = h("p", { class: "err", role: "alert" });
    const form = h("form", { method: "dialog", class: "dform" }, intro ? h("p", { class: "muted pre" }, intro) : null, h("div", { class: "fields" }, fields.map(fieldEl)), err,
      h("div", { class: "dactions" }, h("button", { class: "btn alt", type: "button", onclick: () => dlg.close("cancel") }, "Cancel"), h("button", { class: "btn" + (danger ? " danger" : ""), type: "submit" }, submit)));
    const dlg = h("dialog", { class: "modal" + (wide ? " wide" : ""), "aria-labelledby": "dlg-title" }, h("h2", { id: "dlg-title" }, title), form);
    let result = null;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const out = {};
      for (const f of fields) { const el = form.elements[f.name]; if (el) out[f.name] = f.check ? el.checked : el.value; }
      const bad = validate?.(out);
      if (bad) { err.textContent = bad; return; }
      result = out; dlg.close("ok");
    });
    dlg.addEventListener("close", () => resolve(result));
    open(dlg);
    form.querySelector("input:not([readonly]), select, textarea")?.focus();
  });
}

/**
 * A multi-step dialog. steps: [{ id, label, body (element or function returning one), validate?() -> message|null, onShow?() }].
 * Enter moves to the next step (keyboard-only completion); the last step's button runs `run()`, which may throw to show a message and stay open.
 * Resolves with run()'s result, or null when cancelled.
 */
export function wizardDialog({ title, subtitle = null, steps, submit = "Finish", run, wide = true }) {
  return new Promise((resolve) => {
    let i = 0, result = null, busy = false;
    const last = steps.length - 1;
    const err = h("p", { class: "err", role: "alert" });
    const crumbs = h("ol", { class: "steps", "aria-label": "Steps", hidden: steps.length < 2 }, steps.map((s, k) => h("li", {}, `${k + 1}. ${s.label}`)));
    const panels = steps.map((s) => h("div", { class: "step", hidden: true }, typeof s.body === "function" ? s.body() : s.body));
    const back = h("button", { class: "btn alt", type: "button", onclick: () => show(i - 1) }, "Back");
    const next = h("button", { class: "btn", type: "submit" }, "Next");
    const form = h("form", { method: "dialog", class: "dform" }, subtitle ? h("p", { class: "muted" }, subtitle) : null, crumbs, ...panels, err,
      h("div", { class: "dactions" }, h("button", { class: "btn alt", type: "button", onclick: () => dlg.close("cancel") }, "Cancel"), back, next));
    const dlg = h("dialog", { class: "modal" + (wide ? " wide" : ""), "aria-labelledby": "dlg-title" }, h("h2", { id: "dlg-title" }, title), form);
    function show(n) {
      i = Math.max(0, Math.min(last, n)); err.textContent = "";
      panels.forEach((p, k) => { p.hidden = k !== i; }); [...crumbs.children].forEach((c, k) => { if (k === i) c.setAttribute("aria-current", "step"); else c.removeAttribute("aria-current"); c.className = k < i ? "done" : ""; });
      next.textContent = i === last ? submit : "Next"; back.hidden = i === 0;
      steps[i].onShow?.();
      (panels[i].querySelector("input:not([type=hidden]):not([disabled]), select, textarea") ?? next).focus(); // no field on this step: Enter confirms
    }
    form.addEventListener("submit", async (e) => {
      e.preventDefault(); if (busy) return;
      const bad = steps[i].validate?.(); if (bad) { err.textContent = bad; return; }
      if (i < last) return show(i + 1);
      busy = true; next.disabled = true;
      try { result = await run(); dlg.close("ok"); } catch (ex) { err.textContent = ex.message; busy = false; next.disabled = false; }
    });
    form.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.tagName === "SELECT") { e.preventDefault(); form.requestSubmit(); } }); // a select does not submit on Enter
    dlg.addEventListener("close", () => resolve(result));
    open(dlg); show(0);
  });
}

/** Ask one question. Throws Error("Cancelled") when dismissed or left empty (same contract the old prompt() helper had). */
export async function askDialog(question, def = "", { type = "text", label = null } = {}) {
  const v = await formDialog({ title: question.split("\n")[0].slice(0, 80), intro: question.includes("\n") ? question.split("\n").slice(1).join("\n").trim() : null, fields: [{ name: "v", label: label ?? "Answer", value: def, type, required: def === "" }], submit: "OK" });
  if (v === null || (def === "" && !v.v.trim())) throw new Error("Cancelled");
  return v.v.trim();
}
export async function confirmDialog(message, { label = "Confirm", danger = false, title = "Please confirm" } = {}) {
  return (await formDialog({ title, intro: message, fields: [], submit: label, danger })) !== null;
}
/** Show a value the user must copy (temporary password, key). */
export function noticeDialog(title, message, value = "") {
  // several lines (for example ID details) are shown as text so line breaks survive; a single value stays in a read-only field you can copy
  if (String(value).includes("\n")) return formDialog({ title, intro: `${message}\n\n${value}`, fields: [], submit: "Done" });
  return formDialog({ title, intro: message, fields: value ? [{ name: "v", label: "Value", value, readonly: true }] : [], submit: "Done" });
}

/** A side sheet for details and actions. Returns { el, close }. */
export function sheet(title, ...content) {
  const dlg = h("dialog", { class: "sheet", "aria-labelledby": "sheet-title" },
    h("div", { class: "sheet-head" }, h("h2", { id: "sheet-title" }, title), h("button", { class: "icon-btn", type: "button", "aria-label": "Close", onclick: () => dlg.close() }, icon("x"))), h("div", { class: "sheet-body" }, content));
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  open(dlg);
  return { el: dlg, close: () => dlg.close() };
}

/* ---------- tables: click a heading to sort, type to filter ---------- */
const NUM = /^[−\-+]?\s*[^\d\s\-−+.,]{0,3}\s*\d[\d,.]*\s*[^\d\s]{0,3}$/;
const cellValue = (tr, i) => {
  const t = (tr.children[i]?.textContent ?? "").trim();
  if (NUM.test(t)) { const n = parseFloat(t.replace("−", "-").replace(/[^\d.\-]/g, "")); if (!Number.isNaN(n)) return n; }
  return t.toLowerCase();
};
export function enhanceTable(table, { filter = true } = {}) {
  const tbody = table.tBodies[0];
  if (!tbody) return table;
  const heads = [...table.tHead.rows[0].cells];
  heads.forEach((th, i) => {
    if (!th.textContent.trim()) return;
    th.tabIndex = 0; th.setAttribute("role", "columnheader"); th.classList.add("sortable");
    const sort = () => {
      const dir = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
      heads.forEach((x) => x.removeAttribute("aria-sort")); th.setAttribute("aria-sort", dir);
      const rows = [...tbody.rows].map((r, n) => [r, cellValue(r, i), n]);
      rows.sort((a, b) => (typeof a[1] === "number" && typeof b[1] === "number" ? a[1] - b[1] : String(a[1]).localeCompare(String(b[1]), undefined, { numeric: true })) * (dir === "ascending" ? 1 : -1) || a[2] - b[2]);
      rows.forEach(([r]) => tbody.append(r));
    };
    th.addEventListener("click", sort);
    th.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sort(); } });
  });
  const wrap = h("div", { class: "tablewrap" }, h("div", { class: "scroll" }, table));
  if (filter && tbody.rows.length > 8) {
    const count = h("span", { class: "muted", "aria-live": "polite" });
    const input = h("input", { type: "search", class: "tfilter", placeholder: "Filter this list", "aria-label": "Filter this list", oninput: () => {
      const q = input.value.trim().toLowerCase(); let shown = 0;
      for (const r of tbody.rows) { const ok = !q || r.textContent.toLowerCase().includes(q); r.hidden = !ok; if (ok) shown++; }
      count.textContent = q ? `${shown} of ${tbody.rows.length}` : "";
    } });
    wrap.prepend(h("div", { class: "tbar" }, input, count));
  }
  return wrap;
}

/* ---------- quick search palette ---------- */
export function palette({ search, onPick, groups }) {
  const list = h("ul", { class: "pal-list", role: "listbox", id: "pal-list" });
  const input = h("input", { type: "search", class: "pal-input", placeholder: "Search guests, bookings, rooms", "aria-label": "Search", "aria-controls": "pal-list", autocomplete: "off" });
  const dlg = h("dialog", { class: "palette", "aria-label": "Quick search" }, h("div", { class: "pal-bar" }, icon("search"), input, h("kbd", {}, "Esc")), list,
    h("p", { class: "pal-hint muted" }, "Type 2 or more characters. Up and down to choose, Enter to open."));
  let items = [], active = 0, seq = 0, timer;
  const draw = () => {
    list.replaceChildren(...(items.length ? items.map((it, i) => h("li", { role: "option", "aria-selected": i === active ? "true" : "false", class: i === active ? "on" : "", onclick: () => pick(i) },
      h("span", { class: "pal-kind" }, it.kind), h("span", { class: "pal-main" }, it.title), h("span", { class: "muted pal-sub" }, it.sub ?? ""))) : [h("li", { class: "muted pal-empty" }, input.value.trim().length < 2 ? "" : "No matches")]));
    list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  };
  const pick = (i) => { const it = items[i]; if (!it) return; dlg.close(); onPick(it); };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const n = ++seq, q = input.value.trim();
      if (q.length < 2) { items = []; draw(); return; }
      try { const r = await search(q); if (n === seq) { items = groups(r); active = 0; draw(); } } catch { /* ignore */ }
    }, 150);
  });
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(items.length - 1, active + 1); draw(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); draw(); }
    else if (e.key === "Enter") { e.preventDefault(); pick(active); }
  });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  open(dlg); input.focus(); draw();
}
