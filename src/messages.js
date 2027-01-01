// Guest messages: confirmation, pre-arrival, thank-you. Messages are always stored. If a webhook provider is configured
// (for example a WhatsApp Business solution provider, an SMS gateway or an automation tool) they are POSTed to it, HMAC-signed.
// Without a provider they are marked "manual" and the front desk gets a click-to-send link (wa.me / mailto / sms),
// so the feature works on day one with no paid API and no template approval.
import { createHmac } from "node:crypto";
import { safeFetch } from "./safefetch.js";
import { feeNow, policyText } from "./policy.js";
import { fmt } from "./docs.js";
import { addDays, audit, businessDate, getSetting, need } from "./db.js";

const TEMPLATES = {
  booking_confirmation: (c) => ({
    subject: `Booking confirmed: ${c.hotel} (${c.code})`,
    body: `Dear ${c.guest},\n\nYour booking at ${c.hotel} is confirmed.\nReference: ${c.code}${c.booking_ref ? ` (booking ${c.booking_ref}, rooms booked together)` : ""}\nArrival: ${c.check_in}\nDeparture: ${c.check_out}\nRoom type: ${c.room_type}${c.policy ? `\n\nCancellation and payment: ${c.policy}` : ""}${c.deposit_link ? `\n\nA deposit of ${c.deposit_amount} is due. Pay it by card here: ${c.deposit_link}` : ""}${c.checkin_link ? `\n\nSave time at the desk: ${c.checkin_link}` : ""}\n\n${c.address ? c.address + "\n" : ""}${c.phone ? "Phone: " + c.phone + "\n" : ""}We look forward to welcoming you.`,
  }),
  pre_arrival: (c) => ({
    subject: `Your stay at ${c.hotel} starts tomorrow`,
    body: `Dear ${c.guest},\n\nWe look forward to seeing you tomorrow (${c.check_in}) at ${c.hotel}. Reference: ${c.code}.${c.checkin_link ? `\nComplete your registration online: ${c.checkin_link}` : ""}\nPlease carry a valid photo ID${c.phone ? `. Questions? Call ${c.phone}` : ""}.`,
  }),
  thank_you: (c) => ({
    subject: `Thank you for staying at ${c.hotel}`,
    body: `Dear ${c.guest},\n\nThank you for staying with us (${c.code}). We hope to welcome you again.\n${c.hotel}`,
  }),
};

function context(db, reservationId) {
  const r = db.prepare(
    `SELECT r.*, g.name guest, g.phone, g.email, t.name room_type FROM reservations r JOIN guests g ON g.id = r.guest_id JOIN room_types t ON t.id = r.room_type_id WHERE r.id = ?`).get(reservationId);
  need(r, "Reservation not found", 404, "not_found");
  const base = getSetting(db, "public_base_url").replace(/\/$/, "");
  const policy = policyText(feeNow(db, r).policy, fmt(db));
  return { ...r, policy, hotel: getSetting(db, "hotel_name"), address: getSetting(db, "hotel_address"), phone_hotel: getSetting(db, "hotel_phone"),
    checkin_link: base && r.checkin_token ? `${base}/checkin.html?t=${r.checkin_token}` : "", guest_phone: r.phone };
}

export function queueTemplate(db, reservationId, template, extra = {}) {
  if (getSetting(db, "messages_enabled") !== "1") return [];
  const c = context(db, reservationId);
  const render = TEMPLATES[template];
  need(render, "Unknown template");
  const { subject, body } = render({ ...c, ...extra, phone: c.phone_hotel });
  const out = [];
  const add = (channel, to) => {
    if (!to) return;
    if (db.prepare("SELECT 1 FROM messages WHERE reservation_id = ? AND template = ? AND channel = ?").get(reservationId, template, channel)) return;
    const hasProvider = !!getSetting(db, "message_webhook_url");
    const id = Number(db.prepare("INSERT INTO messages (channel, to_addr, template, subject, body, reservation_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(channel, to, template, subject, body, reservationId, hasProvider ? "queued" : "manual", new Date().toISOString()).lastInsertRowid);
    out.push(id);
  };
  add("email", c.email);
  add("whatsapp", c.guest_phone);
  return out;
}

/** A message about one booking that is not one of the fixed templates (payment reminders). */
export function queueReservationMessage(db, reservationId, template, subject, body) {
  if (getSetting(db, "messages_enabled") !== "1") return [];
  const r = db.prepare("SELECT g.email, g.phone FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.id = ?").get(reservationId);
  const hasProvider = !!getSetting(db, "message_webhook_url"), out = [];
  for (const [channel, to] of [["email", r?.email], ["whatsapp", r?.phone]]) {
    if (!to) continue;
    out.push(Number(db.prepare("INSERT INTO messages (channel, to_addr, template, subject, body, reservation_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(channel, to, template, subject, body, reservationId, hasProvider ? "queued" : "manual", new Date().toISOString()).lastInsertRowid));
  }
  return out;
}

/** A message to a group's contact (not tied to one reservation): stored like any other, sent by the provider or shown to the desk as a click-to-send link. */
export function queueGroupMessage(db, { contact, subject, body }) {
  if (getSetting(db, "messages_enabled") !== "1") return [];
  const hasProvider = !!getSetting(db, "message_webhook_url"), out = [];
  for (const [channel, to] of [["email", contact.email], ["whatsapp", contact.phone]]) {
    if (!to) continue;
    out.push(Number(db.prepare("INSERT INTO messages (channel, to_addr, template, subject, body, reservation_id, status, created_at) VALUES (?, ?, 'group_notice', ?, ?, NULL, ?, ?)")
      .run(channel, to, subject, body, hasProvider ? "queued" : "manual", new Date().toISOString()).lastInsertRowid));
  }
  return out;
}

export function manualLink(m) {
  const digits = String(m.to_addr).replace(/[^\d]/g, "");
  if (m.channel === "whatsapp") return `https://wa.me/${digits}?text=${encodeURIComponent(m.body)}`;
  if (m.channel === "email") return `mailto:${m.to_addr}?subject=${encodeURIComponent(m.subject)}&body=${encodeURIComponent(m.body)}`;
  return `sms:${digits}?body=${encodeURIComponent(m.body)}`;
}

export function listMessages(db, status) {
  return db.prepare("SELECT m.*, r.code FROM messages m LEFT JOIN reservations r ON r.id = m.reservation_id WHERE (? IS NULL OR m.status = ?) ORDER BY m.id DESC LIMIT 200").all(status ?? null, status ?? null)
    .map((m) => ({ ...m, manual_link: m.status === "manual" ? manualLink(m) : undefined }));
}

export function markSent(db, user, id) {
  const info = db.prepare("UPDATE messages SET status = 'sent', sent_at = ? WHERE id = ? AND status IN ('manual','queued','failed')").run(new Date().toISOString(), id);
  need(info.changes === 1, "Message not found or already sent", 404, "not_found");
  audit(db, user?.id, "message.mark_sent", "message", id);
}

export async function flushMessages(db, fetchImpl = safeFetch) {
  const url = getSetting(db, "message_webhook_url"), secret = getSetting(db, "message_webhook_secret");
  if (!url) return { sent: 0, skipped: "message_webhook_url is not set" };
  let sent = 0, failed = 0;
  for (const m of db.prepare("SELECT m.*, r.code FROM messages m LEFT JOIN reservations r ON r.id = m.reservation_id WHERE m.status = 'queued' ORDER BY m.id LIMIT 50").all()) {
    const body = JSON.stringify({ id: m.id, channel: m.channel, to: m.to_addr, template: m.template, subject: m.subject, body: m.body, reservation: m.code });
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", "x-signature": createHmac("sha256", secret).update(body).digest("hex") }, body });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      db.prepare("UPDATE messages SET status = 'sent', sent_at = ? WHERE id = ?").run(new Date().toISOString(), m.id); sent++;
    } catch (err) { db.prepare("UPDATE messages SET status = 'failed', error = ? WHERE id = ?").run(String(err.message).slice(0, 200), m.id); failed++; }
  }
  return { sent, failed };
}

/** Queue pre-arrival messages for everyone arriving on the next business date. */
export function queuePreArrival(db) {
  const tomorrow = addDays(businessDate(db), 1);
  let n = 0;
  for (const r of db.prepare("SELECT id FROM reservations WHERE status = 'reserved' AND check_in = ?").all(tomorrow)) n += queueTemplate(db, r.id, "pre_arrival").length;
  return { queued: n, for_date: tomorrow };
}
