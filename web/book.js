// Public booking page. No card details are collected; payment is at the hotel. Up to 4 rooms per booking, display-only currencies, five interface languages.
const app = document.getElementById("app");
if (new URLSearchParams(location.search).get("embed") === "1") document.documentElement.classList.add("embed");
const h = (tag, attrs = {}, ...kids) => { const el = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v); } for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(String(kid))); return el; };
const api = async (path, method = "GET", body) => {
  const res = await fetch(path, { method, headers: { ...(method !== "GET" && { "x-hotel-csrf": "1", "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Something went wrong");
  return data;
};
const MAX_ROOMS = 4, LANGS = ["en", "es", "hi", "de", "fr"];
const today = new Date().toISOString().slice(0, 10);
const plus = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const pref = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
let state = { prefs: [], family: false, from: plus(today, 1), to: plus(today, 2), adults: 2, children: 0, result: null, error: "", cart: [], done: null, held: null, captcha: "", promo: "", extras: [], quote: null,
  lang: new URLSearchParams(location.search).get("lang") || pref("lang") || (navigator.language || "en").slice(0, 2), currency: pref("currency") || "" };
if (!LANGS.includes(state.lang)) state.lang = "en";
let timer = null, strings = {}, fallback = {};

const t = (key, vars = {}) => String(strings[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
async function loadLang(code) {
  fallback = fallback.title_default ? fallback : await (await fetch("/i18n/en.json")).json();
  strings = code === "en" ? fallback : await (await fetch(`/i18n/${code}.json`)).json().catch(() => ({}));
  state.lang = code; setPref("lang", code); document.documentElement.lang = code;
}

// Money is shown in the hotel currency (what is charged) or, for guidance only, in another currency at the rate the owner typed.
const digitsOf = (cur) => { try { return new Intl.NumberFormat("en", { style: "currency", currency: cur }).resolvedOptions().maximumFractionDigits; } catch { return 2; } };
function money(minor) {
  const r = state.result ?? state.quote; const hotelCur = r?.currency ?? "USD";
  const shown = state.currency && state.currency !== hotelCur ? (r?.display_currencies ?? []).find((c) => c.code === state.currency) : null;
  let n = minor, cur = hotelCur, d = r?.currency_digits ?? digitsOf(hotelCur);
  if (shown) { // integer arithmetic only, rounded half up
    const dt = digitsOf(shown.code), num = BigInt(minor) * BigInt(shown.rate_e8) * 10n ** BigInt(dt), den = 100000000n * 10n ** BigInt(d);
    n = Number((2n * num + den) / (2n * den)); cur = shown.code; d = dt;
  }
  try { return new Intl.NumberFormat(state.lang, { style: "currency", currency: cur }).format(n / 10 ** d); } catch { return `${cur} ${(n / 10 ** d).toFixed(d)}`; }
}

function loadTurnstile(siteKey, box) {
  const mount = () => window.turnstile.render(box, { sitekey: siteKey, callback: (tok) => { state.captcha = tok; }, "expired-callback": () => { state.captcha = ""; } });
  if (window.turnstile) return mount();
  const sc = document.createElement("script"); sc.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"; sc.async = true; sc.onload = mount; document.head.append(sc);
}

const roomsParam = () => state.cart.map((c) => `${c.room_type_id}:${c.adults}:${c.children}`).join(",");
const extraLabel = (x) => `${x.name} · ${money(x.price)} ${t({ night: "extra_night", person_night: "extra_person_night", stay: "extra_stay" }[x.per])}, ${t("extra_hotel")}`;

function topBar() {
  const langs = h("select", { id: "lang", "aria-label": t("language"), onchange: async (e) => { await loadLang(e.target.value); render(); } }, LANGS.map((c) => h("option", { value: c, selected: c === state.lang }, langNames[c] ?? c)));
  const cur = state.result ?? state.quote;
  const curs = cur?.display_currencies?.length ? h("select", { id: "cur", "aria-label": t("currency"), onchange: (e) => { state.currency = e.target.value === cur.currency ? "" : e.target.value; setPref("currency", state.currency); render(); } },
    [cur.currency, ...cur.display_currencies.map((c) => c.code)].map((c) => h("option", { value: c, selected: c === (state.currency || cur.currency) }, c))) : null;
  return h("div", { class: "topbar" }, h("label", { for: "lang" }, t("language")), langs, curs ? [h("label", { for: "cur" }, t("currency")), curs] : null);
}
const langNames = { en: "English", es: "Español", hi: "हिन्दी", de: "Deutsch", fr: "Français" };
const draftBanner = () => (strings._draft ? h("p", { class: "draft", role: "note" }, t("draft")) : null);
const chargedNote = () => { const r = state.result ?? state.quote; if (!r?.display_currencies?.length) return null; return h("p", { class: "muted", id: "charged-note" }, r.display_currencies_as_of ? t("charged_in", { cur: r.currency, date: r.display_currencies_as_of }) : t("charged_in_nodate", { cur: r.currency })); };

function render() {
  clearInterval(timer);
  app.replaceChildren(topBar(), draftBanner());
  if (state.held) {
    const left = h("b", {}), expires = Date.parse(state.held.hold_expires_at);
    const tick = () => { const s = Math.max(0, Math.round((expires - Date.now()) / 1000)); left.textContent = s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : t("expired"); if (!s) { clearInterval(timer); state.error = t("hold_expired"); state.held = null; state.cart = []; render(); } };
    app.append(h("h1", {}, t("confirm_title")), h("div", { class: "ok", role: "status" }, h("p", {}, `${t("reference")} `, h("b", {}, state.held.booking_ref ?? state.held.code), ". ", state.held.message), h("p", {}, `${t("time_left")}: `, left)),
      h("p", {}, h("button", { class: "btn", onclick: async () => { try { state.done = await api("/api/public/confirm", "POST", { token: state.held.checkin_token }); state.held = null; } catch (err) { state.error = err.message; state.held = null; state.cart = []; } render(); } }, t("confirm"))));
    if (state.error) app.append(h("p", { class: "err", role: "alert" }, state.error));
    timer = setInterval(tick, 1000); tick();
    return;
  }
  if (state.done) {
    const d = state.done;
    app.append(h("h1", {}, t("booked_title")), h("div", { class: "ok", role: "status" }, h("p", {}, `${t("your_ref")} `, h("b", {}, d.booking_ref ?? d.code), "."), d.rooms?.length > 1 ? h("p", {}, t("rooms_booked", { codes: d.rooms.map((x) => x.code).join(", ") })) : null, h("p", {}, d.message),
      d.payment ? h("p", {}, t("deposit_msg", { amount: money(d.payment.amount) }), " ", h("a", { class: "btn", href: d.payment.url, target: "_top", rel: "noopener" }, t("pay_deposit"))) : null,
      d.payment_error ? h("p", { class: "err", role: "status" }, d.payment_error) : null,
      h("p", {}, h("a", { href: `/checkin.html?t=${d.checkin_token}`, target: "_top" }, t("register")))));
    return;
  }
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault(); const d = Object.fromEntries(new FormData(e.target));
    state = { ...state, from: d.from, to: d.to, adults: +d.adults, children: +d.children, promo: (d.promo ?? "").trim(), error: "", cart: [], quote: null };
    try { state.result = await api(`/api/public/availability?from=${d.from}&to=${d.to}&adults=${d.adults}&children=${d.children}${state.promo ? `&promo_code=${encodeURIComponent(state.promo)}` : ""}`); } catch (err) { state.error = err.message; state.result = null; }
    render();
  } },
    h("div", { class: "row" }, h("div", {}, h("label", { for: "from" }, t("arrival")), h("input", { id: "from", name: "from", type: "date", min: today, value: state.from, required: true })), h("div", {}, h("label", { for: "to" }, t("departure")), h("input", { id: "to", name: "to", type: "date", min: plus(today, 1), value: state.to, required: true }))),
    h("div", { class: "row" }, h("div", {}, h("label", { for: "adults" }, t("adults")), h("input", { id: "adults", name: "adults", type: "number", min: 1, max: 10, value: state.adults })), h("div", {}, h("label", { for: "children" }, t("children")), h("input", { id: "children", name: "children", type: "number", min: 0, max: 10, value: state.children }))),
    h("div", { class: "row" }, h("div", {}, h("label", { for: "promo" }, t("promo")), h("input", { id: "promo", name: "promo", value: state.promo, maxlength: 24, autocomplete: "off" }))),
    h("p", {}, h("button", { class: "btn", type: "submit" }, t("check"))));
  app.append(h("h1", {}, state.result?.hotel ?? t("title_default")), h("p", { class: "lead" }, t("lead")), form);
  if (state.error) app.append(h("p", { class: "err", role: "alert" }, state.error));
  if (state.result) {
    if (state.result.promo_error) app.append(h("p", { class: "err", role: "status" }, state.result.promo_error));
    if (!state.result.options.length) app.append(h("p", {}, t("none_available")));
    for (const o of state.result.options) {
      const taken = state.cart.filter((c) => c.room_type_id === o.room_type_id).length, canAdd = state.cart.length < MAX_ROOMS && taken < o.available;
      app.append(h("div", { class: "opt" }, h("div", {}, h("b", {}, o.name), h("div", { class: "muted" }, t("nights", { n: o.nights, a: o.max_adults }), o.available <= 2 ? ` · ${t("left", { n: o.available })}` : "")),
        h("div", {}, o.list_total ? [h("s", { class: "muted" }, money(o.list_total)), " "] : null, h("b", {}, money(o.total)), " ", h("button", { class: "btn sm", type: "button", disabled: !canAdd, onclick: () => { state.cart.push({ room_type_id: o.room_type_id, name: o.name, adults: Math.min(state.adults, o.max_adults), children: Math.min(state.children, o.max_children), max_adults: o.max_adults, max_children: o.max_children }); state.quote = null; render(); } }, t("add")))));
    }
    if (state.cart.length >= MAX_ROOMS) app.append(h("p", { class: "muted" }, t("max_rooms", { max: MAX_ROOMS })));
    const note = chargedNote(); if (note) app.append(note);
  }
  if (state.cart.length) cartAndDetails();
}

function cartAndDetails() {
  const cart = h("div", { id: "cart" }, h("h2", {}, t("your_rooms", { n: state.cart.length, max: MAX_ROOMS })),
    state.cart.map((c, i) => h("div", { class: "opt cartrow" }, h("b", {}, t("room_n", { n: i + 1, name: c.name })),
      h("span", {}, h("label", { for: `ca${i}` }, t("adults")), h("input", { id: `ca${i}`, type: "number", min: 1, max: c.max_adults, value: c.adults, onchange: (e) => { c.adults = Math.max(1, Math.min(c.max_adults, +e.target.value || 1)); refreshQuote(); } }),
        " ", h("label", { for: `cc${i}` }, t("children")), h("input", { id: `cc${i}`, type: "number", min: 0, max: c.max_children, value: c.children, onchange: (e) => { c.children = Math.max(0, Math.min(c.max_children, +e.target.value || 0)); refreshQuote(); } })),
      h("button", { class: "btn sm alt", type: "button", onclick: () => { state.cart.splice(i, 1); state.quote = null; render(); } }, t("remove")))));
  const quoteBox = h("div", { id: "quote", "aria-live": "polite" });
  const prefOpts = state.result?.preference_options ?? [];
  const prefs = prefOpts.length ? h("fieldset", {}, h("legend", {}, t("prefs_title")), prefOpts.map((x) => h("label", { class: "check" }, h("input", { type: "checkbox", name: "pref", value: x, checked: state.prefs.includes(x), onchange: (e) => { state.prefs = [...new FormData(e.target.form).getAll("pref")]; } }), h("span", {}, x.replace(/_/g, " "))))) : null;
  const family = state.cart.length === 2 && state.result?.can_connect ? h("label", { class: "check" }, h("input", { type: "checkbox", name: "family", checked: state.family, onchange: (e) => { state.family = e.target.checked; } }), h("span", {}, t("family"))) : null;
  const extras = state.result?.extras?.length ? h("fieldset", {}, h("legend", {}, t("extras")), state.result.extras.map((x) => h("label", { class: "check" }, h("input", { type: "checkbox", name: "extra", value: x.id, checked: state.extras.includes(x.id), onchange: (e) => { state.extras = [...new FormData(e.target.form).getAll("extra")].map(Number); refreshQuote(); } }), h("span", {}, extraLabel(x))))) : null;
  app.append(cart, h("form", { onsubmit: async (e) => {
    e.preventDefault(); const d = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api("/api/public/book", "POST", { rooms: state.cart.map((c) => ({ room_type_id: c.room_type_id, adults: c.adults, children: c.children })), extras: state.extras, captcha_token: state.captcha, check_in: state.from, check_out: state.to, guest_name: d.guest_name, email: d.email, phone: d.phone, notes: d.notes, accept_terms: d.accept === "on", promo_code: state.promo || undefined, prefs: state.prefs, family: state.cart.length === 2 && state.family });
      if (r.confirmed) state.done = r; else state.held = r; state.captcha = "";
    } catch (err) { state.error = err.message; if (window.turnstile) window.turnstile.reset(); state.captcha = ""; }
    render();
  } }, h("fieldset", {}, h("legend", {}, t("details_for", { from: state.from, to: state.to })),
    h("label", { for: "gn" }, t("full_name")), h("input", { id: "gn", name: "guest_name", required: true, autocomplete: "name" }),
    h("label", { for: "em" }, t("email")), h("input", { id: "em", name: "email", type: "email", autocomplete: "email" }),
    h("label", { for: "ph" }, t("phone")), h("input", { id: "ph", name: "phone", type: "tel", autocomplete: "tel" }),
    h("label", { for: "nt" }, t("requests")), h("textarea", { id: "nt", name: "notes", maxlength: 300 }),
    state.result?.policy ? h("details", { open: true }, h("summary", {}, t("policy_title")), h("p", { id: "policy" }, state.result.policy)) : null,
    h("label", { class: "check" }, h("input", { type: "checkbox", name: "accept", required: true }), h("span", {}, t("accept"))),
    prefs, family, extras, quoteBox,
    state.result?.captcha_site_key ? h("div", { id: "captcha", "data-captcha": "1" }) : null,
    h("button", { class: "btn", type: "submit" }, state.result?.hold_minutes ? t("hold") : t("confirm")))));
  const box = document.getElementById("captcha"); if (box) loadTurnstile(state.result.captcha_site_key, box);
  refreshQuote();
}

/** The total the guest will be asked to pay is computed by the server (rooms, promo, extras, deposit), never in the browser. */
async function refreshQuote() {
  const box = document.getElementById("quote"); if (!box || !state.cart.length) return;
  try {
    const q = await api(`/api/public/quote?from=${state.from}&to=${state.to}&rooms=${roomsParam()}${state.extras.length ? `&extras=${state.extras.join(",")}` : ""}${state.promo ? `&promo_code=${encodeURIComponent(state.promo)}` : ""}`);
    state.quote = { ...q, currency_digits: state.result?.currency_digits };
    const row = (label, v, cls) => h("tr", { class: cls }, h("td", {}, label), h("td", { class: "num" }, v));
    box.replaceChildren(h("table", { class: "quote" }, row(t("quote_rooms"), money(q.rooms_total)), q.extras_total ? row(t("quote_extras"), money(q.extras_total)) : null, row(t("quote_total"), money(q.total), "total"), q.deposit_due ? row(t("quote_deposit"), money(q.deposit_due)) : null));
  } catch (err) { box.replaceChildren(h("p", { class: "err", role: "alert" }, err.message)); }
}

await loadLang(state.lang);
render();
