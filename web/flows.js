// Guided front-desk flows (#71). Check-in: guest ID, room, deposit, confirm. Check-out: checklist, payment, done.
// `c` is the shared context from app.js (api, h, money, toMinor, major, toast). Everything is built with h() and textContent.
import { h, wizardDialog } from "./ui.js";

const METHODS = [["cash", "Cash"], ["card", "Card"], ["upi", "UPI"], ["bank", "Bank transfer"]];
const ID_TYPES = ["", "Passport", "National ID", "Driving licence", "Aadhaar", "Voter ID", "Other"];

function field(label, input, help) { return h("div", { class: "fld" }, h("label", {}, label, input), help ? h("small", { class: "muted" }, help) : null); }

/** True when a plain one-click check-in is enough: ID not required or already there, no deposit due, a ready room exists. */
export function needsWizard(prep) {
  return (prep.id.required && !prep.id.present) || prep.deposit.due > 0 || prep.early_fee?.amount > 0 || prep.suggested_room_id == null || prep.guest.blacklisted;
}

/** Charge-or-waive control for a time-based fee. value() -> { charge, reason }. */
function feeControl(c, label, fee, why) {
  const charge = h("input", { type: "radio", name: "feechoice", value: "charge", checked: true }), waive = h("input", { type: "radio", name: "feechoice", value: "waive" });
  const reason = h("input", { name: "fee_reason", placeholder: "Why is it waived?", "aria-label": "Reason for waiving" });
  const el = h("div", {}, h("p", {}, `${why}. A fee of ${c.money(fee.amount)} applies.`),
    h("div", { class: "roomlist", role: "radiogroup", "aria-label": `Fee for ${label}` }, h("label", {}, charge, `Charge ${c.money(fee.amount)}`), h("label", {}, waive, "Waive it")), field("Reason (needed to waive)", reason));
  return { el, value: () => ({ charge: charge.checked, reason: reason.value }), validate: () => (waive.checked && reason.value.trim().length < 3 ? "Say why the fee is waived" : null) };
}

/** Check a guest in. Opens the wizard only when something is needed (or `force`); otherwise checks in directly. Returns the reservation, or throws Error("Cancelled"). */
export async function checkInFlow(c, id, { roomId = null, force = false } = {}) {
  const prep = await c.api(`/api/reservations/${id}/checkin-prep`);
  const chosen = roomId && prep.rooms.find((r) => r.id === roomId && r.ready) ? roomId : prep.suggested_room_id;
  if (!force && !needsWizard(prep) && chosen) return c.api(`/api/reservations/${id}/check-in`, "POST", { room_id: chosen });
  const r = prep.reservation;
  const idInputs = Object.fromEntries(prep.id.fields.map((f) => [f.name, f.name === "id_type"
    ? h("select", { name: f.name }, ID_TYPES.map((t) => h("option", { value: t, selected: t.toLowerCase() === String(f.value).toLowerCase() }, t || "Choose")))
    : h("input", { name: f.name, value: f.value, autocomplete: "off", type: f.name === "date_of_birth" ? "text" : "text", placeholder: f.name === "date_of_birth" ? "YYYY-MM-DD" : "" })]));
  const roomRadios = prep.rooms.map((m) => { const inp = h("input", { type: "radio", name: "room", value: m.id, disabled: !m.ready, checked: m.id === chosen }); return h("label", { class: m.ready ? "" : "off" }, inp, `${m.number}`, m.floor ? ` · floor ${m.floor}` : "", m.assigned ? " · held for this guest" : "", m.reason ? ` · ${m.reason}` : ""); });
  const depAmount = h("input", { name: "dep_amount", type: "number", step: "any", min: "0", value: prep.deposit.due ? c.major(prep.deposit.due) : "" });
  const depMethod = h("select", { name: "dep_method" }, METHODS.map(([v, t]) => h("option", { value: v }, t)));
  const feeChoice = prep.early_fee?.amount > 0 ? feeControl(c, "early check-in", prep.early_fee, `Arriving before ${prep.early_fee.standard_time}`) : null;
  const summary = h("div", { class: "summary" });
  const selectedRoom = () => +(roomRadios.map((l) => l.firstChild).find((i) => i.checked)?.value ?? 0);
  const steps = [
    { id: "id", label: "Guest and ID", body: () => h("div", {},
      prep.guest.blacklisted ? h("p", { class: "err", role: "alert" }, "This guest is marked Do not book. Ask a manager before continuing.") : null,
      prep.guest.vip ? h("p", {}, h("span", { class: "pill ok" }, "VIP")) : null,
      h("p", { class: "muted" }, `${r.code} · ${r.check_in} to ${r.check_out} (${r.nights} night${r.nights === 1 ? "" : "s"}) · ${r.adults + r.children} guest${r.adults + r.children === 1 ? "" : "s"}${r.notes ? " · " + r.notes : ""}`),
      h("p", { class: "muted" }, prep.id.required ? "This hotel requires an ID number or passport before check-in." : "ID details are optional here but usually required by law."),
      h("div", { class: "fields" }, prep.id.fields.map((f) => h("div", { class: "fld half" }, h("label", {}, f.label, idInputs[f.name])))),
      h("p", {}, h("a", { href: `/api/documents/registration/${id}`, target: "_blank", rel: "noopener" }, "Print registration card"))),
      validate: () => (prep.id.required && !prep.id.present && !idInputs.id_number.value.trim() && !idInputs.passport_no.value.trim() ? "Enter an ID number or a passport number" : null) },
    { id: "room", label: "Room", body: () => h("div", {}, h("p", { class: "muted" }, `Rooms of the booked type. Rooms that are dirty, occupied or out of order cannot be chosen.`), h("div", { class: "roomlist", role: "radiogroup", "aria-label": "Room" }, roomRadios)),
      validate: () => (selectedRoom() ? null : "Choose a ready room") },
    ...(feeChoice ? [{ id: "fee", label: "Early arrival", body: () => feeChoice.el, validate: feeChoice.validate }] : []),
    ...(prep.deposit.required > 0 ? [{ id: "deposit", label: "Deposit", body: () => h("div", {}, h("p", { class: "muted" }, prep.policy),
      h("p", {}, `Deposit required ${c.money(prep.deposit.required)} · paid ${c.money(prep.deposit.paid)} · due ${c.money(prep.deposit.due)}`),
      h("div", { class: "fields" }, h("div", { class: "fld half" }, h("label", {}, "Amount taken now (leave empty to skip)", depAmount)), h("div", { class: "fld half" }, h("label", {}, "Method", depMethod)))) }] : []),
    { id: "confirm", label: "Confirm", body: summary, onShow: () => {
      const room = prep.rooms.find((m) => m.id === selectedRoom()), dep = depAmount.value ? c.toMinor(depAmount.value) : 0;
      summary.replaceChildren(h("div", {}, h("b", {}, r.guest), ` · ${r.code}`), h("div", {}, `Room ${room?.number ?? "?"}`), h("div", {}, `ID: ${idInputs.passport_no.value || idInputs.id_number.value || "not recorded"}`), h("div", {}, dep ? `Deposit ${c.money(dep)} by ${depMethod.value}` : "No deposit taken now")); } },
  ];
  const out = await wizardDialog({ title: `Check in ${r.guest}`, steps, submit: "Check in", run: async () => {
    const guest = {}; for (const [k, el] of Object.entries(idInputs)) if (el.value !== "") guest[k] = el.value;
    const body = { room_id: selectedRoom(), guest };
    if (depAmount.value && c.toMinor(depAmount.value) > 0) body.deposit = { method: depMethod.value, amount: c.toMinor(depAmount.value) };
    if (feeChoice) body.early_fee = feeChoice.value();
    return c.api(`/api/reservations/${id}/check-in`, "POST", body);
  } });
  if (!out) throw new Error("Cancelled");
  return out;
}

/** Check a guest out: lists what is wrong, takes the balance, and offers the invoice. Opens the dialog only when there is something to show; `force` always opens it. */
export async function checkOutFlow(c, id, { force = false } = {}) {
  const prep = await c.api(`/api/reservations/${id}/checkout-prep`);
  const quiet = prep.checklist.every((i) => i.level === "info");
  const lateChoice = prep.late_fee?.amount > 0 ? feeControl(c, "late check-out", prep.late_fee, `Leaving after ${prep.late_fee.standard_time}`) : null;
  if (!force && quiet && prep.can_check_out) return c.api(`/api/reservations/${id}/check-out`, "POST");
  const method = h("select", { name: "method" }, METHODS.map(([v, t]) => h("option", { value: v }, t)));
  const owing = prep.balance > 0;
  const list = h("ul", { class: "checklist" }, prep.checklist.map((i) => h("li", {}, h("span", { class: `pill ${i.level === "bad" ? "bad" : i.level === "warn" ? "warn" : ""}` }, i.blocking ? "Fix" : i.level === "warn" ? "Check" : "Note"), h("span", {}, i.text, i.amount ? ` ${c.money(i.amount)}` : ""))));
  const steps = [{ id: "review", label: "Checklist", validate: lateChoice?.validate, body: () => h("div", {}, h("p", { class: "muted" }, `${prep.reservation.guest} · room ${prep.reservation.room} · ${prep.reservation.code}`), list,
    lateChoice ? lateChoice.el : null,
    owing || lateChoice ? h("div", { class: "fields" }, h("div", { class: "fld half" }, h("label", {}, lateChoice ? "Pay the balance (including any late fee) by" : `Take ${c.money(prep.balance)} by`, method))) : null,
    h("p", {}, h("a", { href: `/api/documents/invoice/${prep.folios[0]?.id}`, target: "_blank", rel: "noopener" }, "Preview the bill"))) }];
  const out = await wizardDialog({ title: `Check out ${prep.reservation.guest}`, steps, submit: lateChoice ? "Settle and check out" : owing ? `Take ${c.money(prep.balance)} and check out` : "Check out", wide: false,
    run: async () => { if (!prep.can_check_out && !owing && !lateChoice) throw new Error(prep.checklist.find((i) => i.blocking)?.text ?? "Cannot check out yet"); return c.api(`/api/reservations/${id}/check-out`, "POST", { ...((owing || lateChoice) && { payment: { method: method.value } }), ...(lateChoice && { late_fee: lateChoice.value() }) }); } });
  if (!out) throw new Error("Cancelled");
  return out;
}
