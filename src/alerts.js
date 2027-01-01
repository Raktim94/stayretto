// Owner notifications for security events (#6). Leaf module: depends on db.js only, so auth.js can use it without an import cycle.
// An email is queued in the normal message outbox (sent through the configured webhook provider, or shown as a click-to-send link
// when there is none), addressed to `security_alert_email`, falling back to `hotel_email`. Nothing is queued when neither is set;
// the dashboard alert for the owner (recentLockouts) works either way.
import { getSetting } from "./db.js";

export function notifyOwner(db, subject, body) {
  const to = (getSetting(db, "security_alert_email") || getSetting(db, "hotel_email") || "").trim();
  if (!to) return null;
  const status = getSetting(db, "message_webhook_url") ? "queued" : "manual";
  return Number(db.prepare("INSERT INTO messages (channel, to_addr, template, subject, body, reservation_id, status, created_at) VALUES ('email', ?, 'security_alert', ?, ?, NULL, ?, ?)")
    .run(to, subject, body, status, new Date().toISOString()).lastInsertRowid);
}

/** Lockouts and flood warnings recorded in the last `hours` hours (for the owner's dashboard). */
export function recentLockouts(db, hours = 24) {
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  return db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action IN ('auth.lockout','auth.flood') AND ts > ?").get(since).c;
}
