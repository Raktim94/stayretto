// Business day control (#14): the property's own time zone, a pre-audit checklist, an automatic night audit at a set local time,
// and a guarded "reopen last audit". The business date is a setting that only a night audit moves forward; it is not the calendar date.
import { AppError, addDays, audit, businessDate, getSetting, need, setSetting, tx } from "./db.js";
import { reverseLine, runNightAudit } from "./billing.js";
import { queuePreArrival } from "./messages.js";
import { queueAvailabilityUpdate, queueRateUpdate } from "./channels.js";
import { hotelZone, localNow, validTimezone } from "./clock.js";

export { hotelZone, localNow, validTimezone };

/** Changing the zone before any night audit has run also moves the business date to the hotel's local date (a new install starts on UTC). */
export function applyTimezone(db, user, tz) {
  need(validTimezone(tz), "Unknown time zone. Use a name like Asia/Kolkata or Europe/Madrid.");
  const before = hotelZone(db);
  setSetting(db, "timezone", tz);
  let moved = null;
  if (!db.prepare("SELECT 1 FROM night_audits LIMIT 1").get() && !db.prepare("SELECT 1 FROM folio_lines LIMIT 1").get()) {
    const local = localNow(tz).date;
    if (local !== businessDate(db)) { moved = { from: businessDate(db), to: local }; setSetting(db, "business_date", local); }
  }
  audit(db, user?.id, "settings.update", "setting", "timezone", { from: before, to: tz, business_date_moved: moved });
  return { timezone: tz, business_date_moved: moved };
}

/** What would stop or complicate tonight's audit. `blockers` stop it; warnings are shown but do not. */
export function preAuditChecklist(db) {
  const date = businessDate(db), items = [];
  const add = (key, level, count, text) => { if (count) items.push({ key, level, count, text }); };
  const openOrders = db.prepare("SELECT id FROM orders WHERE status = 'open' AND business_date <= ?").all(date);
  add("open_orders", "block", openOrders.length, `${openOrders.length} open restaurant order${openOrders.length > 1 ? "s" : ""} (${openOrders.map((o) => "#" + o.id).join(", ")}). Bill or void them.`);
  const arrivals = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'reserved' AND check_in <= ? AND hold_expires_at IS NULL").get(date).c;
  add("arrivals_pending", "warn", arrivals, `${arrivals} booking${arrivals > 1 ? "s" : ""} due today (or earlier) never checked in. Check in, or mark no-show.`);
  const overdue = db.prepare("SELECT COUNT(*) c FROM reservations WHERE status = 'checked_in' AND check_out <= ?").get(date).c;
  add("departures_pending", "warn", overdue, `${overdue} guest${overdue > 1 ? "s" : ""} due to leave today still in house.`);
  const shifts = db.prepare("SELECT COUNT(*) c FROM cashier_shifts WHERE closed_at IS NULL").get().c;
  add("open_shifts", "warn", shifts, `${shifts} cashier shift${shifts > 1 ? "s" : ""} still open. Close and count the drawer.`);
  const clocked = db.prepare("SELECT COUNT(*) c FROM attendance WHERE clock_out IS NULL AND business_date < ?").get(date).c;
  add("open_attendance", "warn", clocked, `${clocked} staff clock-in${clocked > 1 ? "s" : ""} from earlier days never clocked out.`);
  const unpaid = db.prepare(`SELECT COUNT(*) c FROM reservations r WHERE r.status = 'checked_out' AND r.check_out = ? AND EXISTS (SELECT 1 FROM folios f WHERE f.reservation_id = r.id AND f.status = 'open')`).get(date).c;
  add("open_folios", "warn", unpaid, `${unpaid} checked-out guest${unpaid > 1 ? "s have" : " has"} a folio that is still open.`);
  return { business_date: date, ready: !items.some((i) => i.level === "block"), items };
}

/** The whole close-of-day: audit, pre-arrival messages, availability push. Used by the button and by the schedule. */
export function closeBusinessDay(db, user) {
  const result = runNightAudit(db, user);
  const pre = queuePreArrival(db);
  queueAvailabilityUpdate(db, result.new_business_date, addDays(result.new_business_date, 365));
  queueRateUpdate(db, result.new_business_date, 365); // the window moves a day, so the feed does too
  return { ...result, pre_arrival_messages_queued: pre.queued };
}

/**
 * Called every minute. Runs the audit when the hotel's local clock has passed `auto_audit_time` (default 02:00) and the
 * business date is behind the local date. A blocked audit is reported once per day and retried every minute.
 */
export function autoAuditTick(db, now = new Date()) {
  if (getSetting(db, "auto_audit_enabled") !== "1") return { ran: false, reason: "disabled" };
  const tz = hotelZone(db), local = localNow(tz, now), bd = businessDate(db);
  const at = /^([01]\d|2[0-3]):[0-5]\d$/.test(getSetting(db, "auto_audit_time") ?? "") ? getSetting(db, "auto_audit_time") : "02:00";
  if (!(local.date > bd && (local.time >= at || local.date > addDays(bd, 1)))) return { ran: false, reason: "not due" };
  const check = preAuditChecklist(db), blockers = check.items.filter((i) => i.level === "block");
  if (blockers.length) {
    const msg = `${bd}: ${blockers.map((b) => b.text).join(" ")}`;
    if (getSetting(db, "auto_audit_blocked_for") !== bd) { setSetting(db, "auto_audit_blocked_for", bd); audit(db, null, "night_audit.auto_blocked", "business_date", bd, msg); }
    setSetting(db, "auto_audit_last_error", msg);
    return { ran: false, reason: "blocked", blockers };
  }
  const result = closeBusinessDay(db, null);
  setSetting(db, "auto_audit_last_error", ""); setSetting(db, "auto_audit_blocked_for", "");
  audit(db, null, "night_audit.auto", "business_date", result.closed, { rooms_posted: result.rooms_posted, warnings: check.items.map((i) => i.key) });
  return { ran: true, ...result };
}

/**
 * Undo the most recent night audit: reverse the room charges it posted and put the business date back.
 * Allowed only while nothing has happened on the new day, within 24 hours, with a written reason, and never into a closed folio.
 */
export function reopenLastAudit(db, user, reason) {
  return tx(db, () => {
    need(typeof reason === "string" && reason.trim().length >= 5, "A reason of at least 5 characters is required to reopen an audit");
    const last = db.prepare("SELECT * FROM night_audits ORDER BY business_date DESC LIMIT 1").get();
    need(last, "No night audit has been run yet", 409, "nothing_to_reopen");
    const current = businessDate(db);
    need(current === addDays(last.business_date, 1), "Only the latest audit can be reopened", 409, "not_latest");
    need(Date.now() - Date.parse(last.closed_at) < 24 * 3600_000, "This audit is more than 24 hours old and can no longer be reopened", 409, "too_old");
    need(!db.prepare("SELECT 1 FROM folio_lines WHERE business_date >= ?").get(current), `Charges or payments are already posted for ${current}. Reverse them first.`, 409, "activity_since");
    need(!db.prepare("SELECT 1 FROM orders WHERE business_date >= ?").get(current), `Restaurant orders exist for ${current}. Void them first.`, 409, "activity_since");
    const lines = db.prepare("SELECT l.id, l.folio_id FROM folio_lines l WHERE (l.ref LIKE ? OR l.ref LIKE ?) AND l.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM folio_lines x WHERE x.reverses_id = l.id)").all(`room:%:${last.business_date}%`, `pkg:%:${last.business_date}%`);
    for (const l of lines) need(db.prepare("SELECT status FROM folios WHERE id = ?").get(l.folio_id).status === "open", "A guest has already been invoiced and checked out with this night on their bill. Reverse that invoice first.", 409, "folio_closed");
    setSetting(db, "business_date", last.business_date); // reversals are dated to the reopened day
    for (const l of lines) reverseLine(db, user, l.id, `night audit ${last.business_date} reopened: ${reason.trim()}`);
    db.prepare("DELETE FROM night_audits WHERE id = ?").run(last.id);
    audit(db, user?.id, "night_audit.reopen", "business_date", last.business_date, { reason: reason.trim(), audit: last, reversed_lines: lines.length });
    return { reopened: last.business_date, business_date: last.business_date, reversed_lines: lines.length };
  });
}
