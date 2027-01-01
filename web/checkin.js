// Guest pre-check-in: registration details and signature, with explicit consent. Linked from the booking confirmation.
const app = document.getElementById("app");
const token = new URLSearchParams(location.search).get("t") ?? "";
const h = (tag, attrs = {}, ...kids) => { const el = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v); } for (const kid of kids.flat(Infinity)) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(String(kid))); return el; };
const api = async (path, method = "GET", body) => {
  const res = await fetch(path, { method, headers: { ...(method !== "GET" && { "x-hotel-csrf": "1", "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Something went wrong");
  return data;
};
const FIELDS = [["name", "Full name"], ["phone", "Phone"], ["email", "Email"], ["nationality", "Nationality"], ["gender", "Gender"], ["date_of_birth", "Date of birth", "date"], ["address", "Home address"],
  ["id_type", "ID type (passport, national ID, driving licence)"], ["id_number", "ID number"], ["passport_no", "Passport number (foreign guests)"], ["passport_issue_place", "Passport place of issue"], ["passport_issue_date", "Passport date of issue", "date"],
  ["passport_expiry", "Passport expiry", "date"], ["visa_no", "Visa number"], ["visa_type", "Visa type"], ["visa_expiry", "Visa expiry", "date"], ["arrived_from", "Arriving from"], ["next_destination", "Next destination"], ["purpose_of_visit", "Purpose of visit"], ["company", "Company (optional)"], ["tax_id", "Tax ID for the invoice (optional)"]];

async function main() {
  let info;
  try { info = await api(`/api/public/precheckin?token=${encodeURIComponent(token)}`); } catch (e) { app.replaceChildren(h("h1", {}, "Link not valid"), h("p", { class: "err", role: "alert" }, e.message), h("p", {}, "You can complete registration at the front desk.")); return; }
  const canvas = h("canvas", { width: 600, height: 140, "aria-label": "Draw your signature" });
  const ctx = canvas.getContext("2d"); let drawing = false, signed = false;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height]; };
  canvas.addEventListener("pointerdown", (e) => { drawing = true; const [x, y] = pos(e); ctx.beginPath(); ctx.moveTo(x, y); canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener("pointermove", (e) => { if (!drawing) return; const [x, y] = pos(e); ctx.lineWidth = 2.5; ctx.lineCap = "round"; ctx.strokeStyle = "#111"; ctx.lineTo(x, y); ctx.stroke(); signed = true; });
  canvas.addEventListener("pointerup", () => { drawing = false; });
  const msg = h("p", { role: "alert", class: "err" });
  const compBox = h("div", { id: "companions" }), MAXC = 8;
  const addComp = () => { if (compBox.children.length >= MAXC) return; const n = compBox.children.length;
    const f = (name, label, type = "text", extra = {}) => [h("label", { for: `c${n}${name}` }, label), h("input", { id: `c${n}${name}`, name: `c${name}`, type, maxlength: 120, autocomplete: "off", ...extra })];
    const row = h("div", { class: "comp" }, f("name", "Name"), f("relation", "Relation (spouse, child ...)"), f("age", "Age", "number", { min: 0, max: 120 }), f("nationality", "Nationality"), f("id", "ID or passport number"),
      h("button", { class: "btn alt sm", type: "button", onclick: () => row.remove() }, "Remove this person")); compBox.append(row); };
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault(); msg.textContent = "";
    const d = Object.fromEntries(new FormData(e.target)); const body = { token, consent: d.consent === "on" };
    body.companions = [...compBox.querySelectorAll(".comp")].map((row) => { const v = (n) => row.querySelector(`[name=c${n}]`).value.trim(); return { name: v("name"), relation: v("relation"), age: v("age"), nationality: v("nationality"), id_number: v("id") }; }).filter((c) => c.name || c.id_number);
    body.companions_ok = d.companions_ok === "on";
    for (const [k] of FIELDS) body[k] = d[k] ?? "";
    if (signed) body.signature = canvas.toDataURL("image/png");
    try { await api("/api/public/precheckin", "POST", body); app.replaceChildren(h("h1", {}, "Thank you"), h("div", { class: "ok", role: "status" }, h("p", {}, `Your registration for ${info.hotel} (${info.code}) is complete. Please bring the same ID to the front desk.`))); } catch (err) { msg.textContent = err.message; }
  } },
    h("fieldset", {}, h("legend", {}, "Your details"), FIELDS.map(([k, label, type]) => [h("label", { for: k }, label), h("input", { id: k, name: k, type: type ?? "text", value: info.guest[k] ?? "", maxlength: 300 })])),
    h("fieldset", {}, h("legend", {}, "People travelling with you"), info.companions?.length ? h("p", { class: "muted" }, `Already recorded: ${info.companions.map((c) => c.name).join(", ")}.`) : null, compBox,
      h("button", { class: "btn alt sm", type: "button", onclick: addComp }, "Add a person"),
      h("label", { class: "check" }, h("input", { type: "checkbox", name: "companions_ok" }), h("span", {}, "I may give the hotel these people's details, and they know the hotel records them for registration and legal reporting (needed only if you add people)."))),
    h("fieldset", {}, h("legend", {}, "Signature"), canvas, h("button", { class: "btn alt sm", type: "button", onclick: () => { ctx.clearRect(0, 0, canvas.width, canvas.height); signed = false; } }, "Clear")),
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "consent", required: true }), h("span", {}, `I confirm these details are correct and I consent to ${info.hotel} recording them for registration, safety and legal reporting, and keeping them for as long as the law requires.`)),
    msg, h("button", { class: "btn", type: "submit" }, "Submit registration"));
  app.replaceChildren(h("h1", {}, "Online check-in"), h("p", { class: "lead" }, `${info.hotel} · ${info.code} · ${info.check_in} to ${info.check_out} · ${info.room_type}`), ...(info.completed ? [h("p", { class: "ok" }, "You have already submitted your details. You can update them below.")] : []), form);
}
main();
