// Time zone helpers shared by the night audit and booking policies. No imports from the rest of the app, so nothing can cycle through here.
import { getSetting } from "./db.js";

export function validTimezone(tz) {
  if (typeof tz !== "string" || !tz.trim()) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
}
export const hotelZone = (db) => { const z = getSetting(db, "timezone"); return validTimezone(z) ? z : "UTC"; };

/** Local calendar date (YYYY-MM-DD) and time (HH:MM) in an IANA zone. */
export function localNow(tz, now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

