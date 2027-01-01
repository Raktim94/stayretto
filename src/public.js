// Public, unauthenticated surface: direct-booking search/book and guest pre-check-in. Disabled unless the owner turns it on.
// It never accepts card details. Payment is at the property, or by a payment link the front desk sends.
import { AppError, addDays, businessDate, getSetting, int, isDate, need, nightsBetween, tx } from "./db.js";
import { applyPromo, checkRestrictions, quote } from "./pricing.js";
import { confirmHold, expireHolds, roomTypeAvailability } from "./stays.js";
import { MAX_ROOMS, createBooking } from "./booking.js";
import { cleanTags, tagList } from "./tags.js";
import { safeFetch } from "./safefetch.js";
import { defaultPolicy, feeNow, policyText } from "./policy.js";
import { addReservationPackage, onlinePackages, priceExtras } from "./packages.js";
import { createStripeLink, stripeStatus } from "./stripe.js";
import { currencyDigits, fmt } from "./docs.js";
import { queueTemplate } from "./messages.js";
import { updateGuest } from "./guests.js";
import { addCompanion, listCompanions } from "./guestdata.js";
import { maskedGuest } from "./pii.js";

const hitsByDb = new WeakMap(); // one throttle table per hotel database, so in hosted mode one hotel's spam never limits another's guests
function throttle(db, ip, max, windowMs) {
  const hits = hitsByDb.get(db) ?? hitsByDb.set(db, new Map()).get(db);
  const now = Date.now();
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < 3600_000)) hits.delete(k); // keep memory bounded
  const list = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  if (list.length >= max) throw new AppError("Too many requests. Please try again later.", 429, "throttled");
  list.push(now); hits.set(ip, list);
}
const enabled = (db) => need(getSetting(db, "online_booking_enabled") === "1", "Online booking is not enabled", 404, "not_found");

export function publicAvailability(db, { from, to, adults = 1, children = 0, promo_code = "" }) {
  enabled(db);
  expireHolds(db);
  need(isDate(from) && isDate(to) && to > from && from >= businessDate(db), "Choose valid dates in the future");
  need(nightsBetween(from, to) <= 30, "Online bookings are limited to 30 nights");
  const out = []; let promoError = null;
  for (const t of db.prepare("SELECT * FROM room_types ORDER BY base_rate").all()) {
    if (Number(adults) > t.max_adults || Number(children) > t.max_children) continue;
    if (roomTypeAvailability(db, t.id, from, to).min_available < 1) continue;
    try { checkRestrictions(db, t.id, null, from, to); } catch { continue; }
    let nights = quote(db, t.id, null, from, to, { adults: Number(adults), children: Number(children) }), promo = null;
    if (promo_code) { try { ({ nights, promo } = applyPromo(db, promo_code, t.id, from, to, nights)); } catch (e) { if (e.code === "promo_invalid") { promoError ??= e.message; } else throw e; } }
    out.push({ room_type_id: t.id, name: t.name, available: Math.min(MAX_ROOMS, roomTypeAvailability(db, t.id, from, to).min_available), description: t.description, max_adults: t.max_adults, max_children: t.max_children, nights: nights.length, total: nights.reduce((a, n) => a + n.rate, 0),
      ...(promo && { list_total: nights.reduce((a, n) => a + (n.list_rate ?? n.rate), 0), promo: promo.code }) });
  }
  return { hotel: getSetting(db, "hotel_name"), currency: getSetting(db, "currency"), ...displayCurrencies(db), preference_options: preferenceOptions(db), can_connect: db.prepare("SELECT COUNT(*) c FROM room_connections").get().c > 0, from, to, options: out, extras: onlinePackages(db), promo_error: promo_code && !out.some((o) => o.promo) ? promoError : null,
    captcha_site_key: getSetting(db, "turnstile_site_key") || null, hold_minutes: holdMinutes(db), policy: policyText(defaultPolicy(db), fmt(db)) };
}

/** The room feature tags a guest may ask for on the booking page: only tags that real, active rooms carry. */
function preferenceOptions(db) {
  const tags = new Set();
  for (const r of db.prepare("SELECT features FROM rooms WHERE active = 1 AND features != ''").all()) for (const t of tagList(r.features)) tags.add(t);
  return [...tags].sort().slice(0, 20);
}

/** Display-only currencies. The owner types the rates (setting display_currency_rates, one "USD 0.012" per line); nothing is ever fetched. Charging stays in the hotel currency. */
export function parseCurrencyRates(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const m = /^([A-Za-z]{3})\s+(\d{1,9})(?:\.(\d{1,8}))?$/.exec(line);
    need(m, `Currency rates: one per line, like "USD 0.012" (1 unit of the hotel currency in that currency). Not understood: "${line.slice(0, 40)}"`);
    const rate_micro = Number(m[2]) * 1e8 + Number((m[3] ?? "").padEnd(8, "0")); // integer: 1e-8 units, so no floating point is kept
    need(rate_micro > 0, "A currency rate must be above zero");
    out.push({ code: m[1].toUpperCase(), rate_e8: rate_micro });
  }
  need(out.length <= 8, "At most 8 display currencies");
  need(new Set(out.map((x) => x.code)).size === out.length, "A currency is listed twice");
  return out;
}
function displayCurrencies(db) {
  let list = []; try { list = parseCurrencyRates(getSetting(db, "display_currency_rates")); } catch { /* bad stored text: show none */ }
  return { display_currencies: list, display_currencies_as_of: list.length ? getSetting(db, "display_currency_rates_at") || null : null, charged_in: getSetting(db, "currency"), currency_digits: currencyDigits(getSetting(db, "currency")) };
}

/**
 * The price the guest will actually pay for a selection, decided here: rooms (with promo), extras, grand total and the deposit the hotel's default terms ask for.
 * q.rooms = "typeId:adults:children,typeId:adults:children" (1-4); q.extras = "id,id".
 */
export function publicQuote(db, q) {
  enabled(db); expireHolds(db);
  const { from, to } = q;
  need(isDate(from) && isDate(to) && to > from && from >= businessDate(db), "Choose valid dates in the future");
  need(nightsBetween(from, to) <= 30, "Online bookings are limited to 30 nights");
  const spec = String(q.rooms ?? "").split(",").filter(Boolean).map((x) => { const [t, a, c] = x.split(":").map(Number); return { room_type_id: t, adults: a || 1, children: c || 0 }; });
  need(spec.length >= 1 && spec.length <= MAX_ROOMS && spec.every((x) => Number.isInteger(x.room_type_id)), `Choose between 1 and ${MAX_ROOMS} rooms`);
  const ids = String(q.extras ?? "").split(",").filter(Boolean).map(Number);
  const offered = new Set(onlinePackages(db).map((x) => x.id));
  need(ids.length <= 5 && ids.every((x) => Number.isInteger(x) && offered.has(x)), "One of the extras is not available online");
  const policy = defaultPolicy(db), n = nightsBetween(from, to), want = new Map();
  const rooms = spec.map((x, i) => {
    const t = db.prepare("SELECT * FROM room_types WHERE id = ?").get(x.room_type_id); need(t, "Room type not found", 404, "not_found");
    need(x.adults <= t.max_adults && x.children <= t.max_children, `${t.name} sleeps at most ${t.max_adults} adults and ${t.max_children} children`);
    want.set(t.id, (want.get(t.id) ?? 0) + 1);
    checkRestrictions(db, t.id, null, from, to);
    let nights = quote(db, t.id, null, from, to, { adults: x.adults, children: x.children }), promo = null;
    if (q.promo_code) { try { ({ nights, promo } = applyPromo(db, q.promo_code, t.id, from, to, nights)); } catch (e) { if (e.code !== "promo_invalid") throw e; } }
    const extras = priceExtras(db, ids.filter((id) => i === 0 || !isStayExtra(db, id)), { nights: n, adults: x.adults, children: x.children });
    const room_total = nights.reduce((a, z) => a + z.rate, 0), extras_total = extras.reduce((a, z) => a + z.total, 0);
    return { room_type_id: t.id, name: t.name, adults: x.adults, children: x.children, room_total, extras, extras_total, deposit: Math.round(((room_total + extras_total) * policy.deposit_bp) / 10000), ...(promo && { promo: promo.code }) };
  });
  for (const [id, k] of want) if (roomTypeAvailability(db, id, from, to).min_available < k) throw new AppError(`Not enough ${db.prepare("SELECT name FROM room_types WHERE id = ?").get(id).name} rooms are free for those dates`, 409, "no_availability");
  const total = rooms.reduce((a, r) => a + r.room_total + r.extras_total, 0);
  return { currency: getSetting(db, "currency"), nights: n, rooms, rooms_total: rooms.reduce((a, r) => a + r.room_total, 0), extras_total: rooms.reduce((a, r) => a + r.extras_total, 0), total,
    deposit_due: rooms.reduce((a, r) => a + r.deposit, 0), deposit_bp: policy.deposit_bp, ...displayCurrencies(db) };
}

const holdMinutes = (db) => { const v = getSetting(db, "online_hold_minutes"); return v === undefined || v === "" ? 15 : Math.max(0, Math.min(120, Number(v) || 0)); };
const normPhone = (p) => String(p ?? "").replace(/[^\d+]/g, "");
const normName = (n) => String(n).toLowerCase().replace(/\s+/g, " ").trim();

/** Cloudflare Turnstile verification. Active only when turnstile_secret is set. `verify` can be replaced in tests. */
export const captcha = { verify: async (secret, token, ip) => {
  const res = await safeFetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ secret, response: token, ...(ip && { remoteip: ip }) }).toString() });
  return !!JSON.parse(await res.text()).success;
} };

/** Reuse an existing profile only when the contact AND the name match, so a stranger cannot attach bookings (or later edits) to someone else's profile. */
export function findMatchingGuest(db, { name, email, phone }) {
  const em = String(email ?? "").trim().toLowerCase(), ph = normPhone(phone);
  if (!em && ph.length < 7) return null;
  const rows = db.prepare("SELECT id, name, email, phone, blacklisted FROM guests WHERE name != 'Erased guest' AND ((? != '' AND lower(email) = ?) OR (? != '' AND phone != ''))").all(em, em, ph);
  return rows.find((g) => normName(g.name) === normName(name) && ((em && g.email.toLowerCase() === em) || (ph.length >= 7 && normPhone(g.phone) === ph))) ?? null;
}

export async function publicBook(db, body, ip = "", { fetchImpl } = {}) {
  enabled(db);
  throttle(db, ip, 10, 3600_000);
  const secret = getSetting(db, "turnstile_secret");
  if (secret) {
    need(typeof body.captcha_token === "string" && body.captcha_token.length > 0 && body.captcha_token.length < 4096, "Please complete the security check", 400, "captcha_required");
    let ok = false; try { ok = await captcha.verify(secret, body.captcha_token, ip); } catch { /* treated as failed */ }
    need(ok, "The security check failed. Please try again.", 400, "captcha_failed");
  }
  expireHolds(db);
  // extras are checked before anything is created, so a bad request leaves no half-made booking behind
  const extras = Array.isArray(body.extras) ? body.extras : [];
  need(extras.length <= 5, "Too many extras");
  const offered = new Set(onlinePackages(db).map((x) => x.id));
  for (const x of extras) need(Number.isInteger(x) && offered.has(x), "One of the extras is not available online");
  need(typeof body.guest_name === "string" && body.guest_name.trim().length >= 2, "Your name is required");
  need(typeof body.email === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email) || typeof body.phone === "string" && body.phone.replace(/\D/g, "").length >= 7, "A valid email or phone number is required");
  need(body.accept_terms === true, "Please accept the booking terms");
  need(isDate(body.check_in) && isDate(body.check_out) && nightsBetween(body.check_in, body.check_out) <= 30, "Online bookings are limited to 30 nights");
  const name = body.guest_name.trim().slice(0, 120), email = String(body.email ?? "").slice(0, 160), phone = String(body.phone ?? "").slice(0, 40);
  const hold = holdMinutes(db);
  const asked = Array.isArray(body.rooms) ? body.rooms : [{ room_type_id: body.room_type_id }];
  need(asked.length >= 1 && asked.length <= MAX_ROOMS, `Choose between 1 and ${MAX_ROOMS} rooms`);
  const rooms = asked.map((x) => ({ room_type_id: int(x?.room_type_id, "room_type_id"), adults: x?.adults ?? body.adults ?? 1, children: x?.children ?? body.children ?? 0 }));
  // a contact may have at most 3 unconfirmed holds at once, so one person cannot lock up the hotel
  if (hold > 0) {
    const em = email.trim().toLowerCase(), ph = normPhone(phone);
    const open = db.prepare(`SELECT COUNT(DISTINCT COALESCE(r.booking_ref, r.id)) c FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.hold_expires_at > ? AND r.status = 'reserved'
      AND ((? != '' AND lower(g.email) = ?) OR (? != '' AND REPLACE(REPLACE(REPLACE(g.phone, ' ', ''), '-', ''), '(', '') = ?))`).get(new Date().toISOString(), em, em, ph, ph).c;
    need(open < 3, "You already have bookings waiting for confirmation. Please confirm or wait a few minutes.", 429, "too_many_holds");
  }
  const known = findMatchingGuest(db, { name, email, phone });
  need(!known?.blacklisted, "We could not complete this booking online. Please contact the hotel.", 403, "not_available_online");
  const wantPrefs = Array.isArray(body.prefs) ? body.prefs.map(String) : [];
  const offeredPrefs = new Set(preferenceOptions(db));
  for (const t of wantPrefs) need(offeredPrefs.has(t), "One of the room preferences is not available");
  need(wantPrefs.length <= 6, "Too many room preferences");
  if (body.family) need(rooms.length === 2 && db.prepare("SELECT COUNT(*) c FROM room_connections").get().c > 0, "Connecting rooms can only be asked for when booking two rooms");
  const made = createBooking(db, { id: null, role: "online" }, { rooms, family: !!body.family, ...(wantPrefs.length && { prefs: cleanTags(wantPrefs) }), ...(known ? { guest_id: known.id } : { guest_name: name, email, phone }),
    check_in: body.check_in, check_out: body.check_out, source: "website", notes: String(body.notes ?? "").slice(0, 300), hold_minutes: hold, promo_code: body.promo_code ? String(body.promo_code).slice(0, 24) : undefined });
  made.reservations.forEach((r, i) => { for (const x of extras) if (i === 0 || !isStayExtra(db, x)) addReservationPackage(db, null, r.id, x, "extra"); });
  const view = bookingView(db, made.reservations.map((r) => r.id));
  if (!hold) { const dep = await depositLink(db, made.reservations.map((r) => r.id), fetchImpl); confirmationMessages(db, made.reservations.map((r) => r.id), dep); return { ...dep, ...view, confirmed: true, message: "Your booking is confirmed. Payment is taken at the hotel unless the hotel contacts you with a payment link." }; }
  return { ...view, confirmed: false, message: `We are holding your ${rooms.length > 1 ? "rooms" : "room"} for ${hold} minutes. Confirm to complete the booking.` };
}

/** The confirmation message carries the deposit link only when a deposit is due and the gateway made one. */
function confirmationMessages(db, ids, dep) {
  for (const id of ids) queueTemplate(db, id, "booking_confirmation", dep.payment ? { deposit_link: dep.payment.url, deposit_amount: fmt(db)(dep.payment.amount) } : {});
}
const isStayExtra = (db, id) => db.prepare("SELECT per FROM packages WHERE id = ?").get(id)?.per === "stay"; // a once-per-stay extra is charged once for the whole booking
/** What the guest sees after booking: the first room's code and token (kept for single-room callers) plus every room. */
function bookingView(db, ids) {
  const rows = ids.map((id) => db.prepare("SELECT id, code, checkin_token, hold_expires_at, booking_ref FROM reservations WHERE id = ?").get(id));
  return { code: rows[0].code, checkin_token: rows[0].checkin_token, hold_expires_at: rows[0].hold_expires_at, ...(rows[0].booking_ref && { booking_ref: rows[0].booking_ref }),
    rooms: rows.map((r) => ({ code: r.code, checkin_token: r.checkin_token })) };
}

/** Guest confirms a held booking with the token from the booking response. */
export async function publicConfirm(db, token, ip = "", { fetchImpl } = {}) {
  enabled(db);
  throttle(db, "cf:" + ip, 30, 3600_000);
  need(typeof token === "string" && /^[a-f0-9]{32}$/.test(token), "Invalid link", 404, "not_found");
  const r = db.prepare("SELECT id, code, checkin_token, booking_ref FROM reservations WHERE checkin_token = ?").get(token);
  need(r, "Invalid link", 404, "not_found");
  const out = confirmHold(db, null, r.id);
  const ids = r.booking_ref ? db.prepare("SELECT id FROM reservations WHERE booking_ref = ? AND status = 'reserved' ORDER BY id").all(r.booking_ref).map((x) => x.id) : [r.id];
  const dep = await depositLink(db, ids, fetchImpl);
  if (!out.already) confirmationMessages(db, ids, dep);
  return { ...dep, ...bookingView(db, ids), confirmed: true, message: "Your booking is confirmed. Payment is taken at the hotel unless the hotel contacts you with a payment link." };
}

/** When the booking's terms ask for a deposit and a card gateway is set up, give the guest a link to pay it. A gateway problem never fails the booking. */
async function depositLink(db, ids, fetchImpl) {
  if (!stripeStatus(db).configured) return {};
  const rows = ids.map((id) => db.prepare("SELECT * FROM reservations WHERE id = ?").get(id));
  const due = rows.reduce((a, r) => a + feeNow(db, r).deposit_required, 0);
  if (!due) return {};
  try {
    const folio = db.prepare("SELECT id FROM folios WHERE reservation_id = ? ORDER BY id LIMIT 1").get(ids[0]);
    const link = await createStripeLink(db, null, { folio_id: folio.id, amount: due, description: `Deposit for booking ${rows[0].booking_ref ?? rows[0].code}` }, fetchImpl ? { fetchImpl } : {});
    return { payment: { amount: due, url: link.url } };
  } catch { return { payment_error: "The deposit payment link could not be created. The hotel will contact you to arrange the deposit." }; }
}

const REG_FIELDS = ["name", "phone", "email", "nationality", "state", "address", "gender", "date_of_birth", "id_type", "id_number", "passport_no", "passport_issue_place",
  "passport_issue_date", "passport_expiry", "visa_no", "visa_type", "visa_expiry", "arrived_from", "next_destination", "purpose_of_visit", "company", "tax_id", "signature"];

function byToken(db, token) {
  need(typeof token === "string" && /^[a-f0-9]{32}$/.test(token), "Invalid link", 404, "not_found");
  const r = db.prepare("SELECT r.id, r.code, r.status, r.check_in, r.check_out, r.guest_id, r.precheckin_at, t.name room_type FROM reservations r JOIN room_types t ON t.id = r.room_type_id WHERE r.checkin_token = ?").get(token);
  need(r && ["reserved", "checked_in"].includes(r.status), "This link is no longer valid", 404, "not_found");
  return r;
}

export function getPrecheckin(db, token, ip = "") {
  throttle(db, "pc:" + ip, 60, 3600_000);
  const r = byToken(db, token);
  const g = db.prepare("SELECT * FROM guests WHERE id = ?").get(r.guest_id);
  return { hotel: getSetting(db, "hotel_name"), code: r.code, check_in: r.check_in, check_out: r.check_out, room_type: r.room_type, completed: !!r.precheckin_at,
    guest: (() => { const m = maskedGuest(db, g); return Object.fromEntries(REG_FIELDS.filter((k) => k !== "signature").map((k) => [k, m[k] ?? ""])); })(), privacy_notice: getSetting(db, "privacy_notice") ?? "", companions: listCompanions(db, r.id).map((c) => ({ name: c.name, relation: c.relation, age: c.age, nationality: c.nationality })) };
}

export function submitPrecheckin(db, token, body, ip = "") {
  throttle(db, "pcs:" + ip, 20, 3600_000);
  const r = byToken(db, token);
  need(body.consent === true, "Please confirm that you consent to the hotel recording these details");
  const fields = {};
  for (const k of REG_FIELDS) if (typeof body[k] === "string") fields[k] = body[k].slice(0, k === "signature" ? 120000 : 300);
  if (fields.signature) need(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(fields.signature), "Invalid signature image");
  if (fields.name !== undefined) need(fields.name.trim().length >= 2, "Name is required");
  // people travelling with the guest: validated first, so a bad row changes nothing. A name already on the booking is not added twice (the form can be sent again).
  const comps = Array.isArray(body.companions) ? body.companions : [];
  need(comps.length <= 8, "At most 8 companions can be added online. The desk can add more.");
  if (comps.length) need(body.companions_ok === true, "Please confirm that you may give the hotel the details of the people travelling with you");
  for (const c of comps) { need(c && typeof c.name === "string" && c.name.trim().length >= 2, "Each companion needs a name"); need(c.age === undefined || c.age === "" || (Number.isInteger(Number(c.age)) && Number(c.age) >= 0 && Number(c.age) <= 120), "A companion's age is a whole number from 0 to 120"); }
  tx(db, () => {
    updateGuest(db, null, r.guest_id, { ...fields, consent: true });
    const have = new Set(listCompanions(db, r.id).map((c) => c.name.trim().toLowerCase()));
    for (const c of comps) if (!have.has(c.name.trim().toLowerCase())) { addCompanion(db, null, r.id, { name: c.name, relation: c.relation, age: c.age, nationality: c.nationality, id_number: c.id_number }); have.add(c.name.trim().toLowerCase()); }
    db.prepare("UPDATE reservations SET precheckin_at = ? WHERE id = ?").run(new Date().toISOString(), r.id);
  });
  return { ok: true, code: r.code };
}

export { addDays };
