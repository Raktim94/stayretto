import { notifyOwner } from "./alerts.js";
import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { AppError, audit, need } from "./db.js";
import { verifyTotp } from "./totp.js";

export const ROLES = ["owner", "manager", "front_desk", "housekeeping", "restaurant", "accountant"];

const P = {
  owner: ["*"],
  manager: ["stays", "folio", "folio.reverse", "rooms", "hk", "restaurant", "payroll", "reports", "setup", "night_audit", "attendance", "audit", "guests", "accounts", "ops", "stock", "messages", "channels", "approve"],
  front_desk: ["stays", "folio", "rooms", "hk", "night_audit", "attendance.self", "guests", "ops", "messages", "accounts.read"],
  housekeeping: ["rooms", "hk", "ops", "attendance.self"],
  restaurant: ["restaurant", "rooms.read", "stock", "attendance.self"],
  accountant: ["folio.read", "reports", "payroll", "audit", "rooms.read", "accounts", "guests.read"],
};

/** Every permission a custom role may be given, with plain-language labels. Built-in roles use the same names. */
export const PERMISSIONS = [
  { key: "stays", label: "Bookings: create, change, check in and out", group: "Front desk" },
  { key: "stays.read", label: "Bookings: view only", group: "Front desk" },
  { key: "guests", label: "Guest profiles: edit", group: "Front desk" },
  { key: "guests.read", label: "Guest profiles: view only", group: "Front desk" },
  { key: "folio", label: "Bills: post charges and payments, close", group: "Money" },
  { key: "folio.read", label: "Bills: view only", group: "Money" },
  { key: "folio.reverse", label: "Bills: reverse lines, override booking rules", group: "Money" },
  { key: "accounts", label: "Company accounts and receivables: manage", group: "Money" },
  { key: "accounts.read", label: "Company accounts and receivables: view only", group: "Money" },
  { key: "night_audit", label: "Run night audit", group: "Money" },
  { key: "reports", label: "Reports and exports", group: "Money" },
  { key: "rooms", label: "Rooms and rates: manage", group: "Operations" },
  { key: "rooms.read", label: "Rooms: view only", group: "Operations" },
  { key: "hk", label: "Housekeeping status", group: "Operations" },
  { key: "ops", label: "Maintenance, lost and found", group: "Operations" },
  { key: "restaurant", label: "Restaurant: take and bill orders", group: "Operations" },
  { key: "restaurant.read", label: "Restaurant: view only", group: "Operations" },
  { key: "stock", label: "Stock and recipes", group: "Operations" },
  { key: "payroll", label: "Staff and payroll", group: "Back office" },
  { key: "attendance", label: "Attendance: all staff", group: "Back office" },
  { key: "attendance.self", label: "Attendance: own clock in and out", group: "Back office" },
  { key: "messages", label: "Guest messages", group: "Back office" },
  { key: "channels", label: "Channels and integrations", group: "Back office" },
  { key: "audit", label: "Audit log", group: "Back office" },
  { key: "setup", label: "Hotel setup", group: "Back office" },
  { key: "approve", label: "Approve requests from other staff (four-eyes)", group: "Back office" },
];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

/** `who` is a role name, or a user object ({ role, perms }). A user with `perms` (custom role) is judged on that list alone. */
export const can = (who, perm) => {
  const role = typeof who === "string" ? who : who?.role;
  const set = (typeof who === "object" && Array.isArray(who?.perms) ? who.perms : P[role]) ?? [];
  return set.includes("*") || set.includes(perm) || set.includes(perm.split(".")[0] + ".*") || ((perm.endsWith(".read") || perm.endsWith(".self")) && set.includes(perm.split(".")[0]));
};
/** The explicit permission list for a built-in role, for clients. */
export const permsOfRole = (role) => P[role] ?? [];

// Hashing runs on libuv worker threads (async scrypt) so a login flood cannot freeze the event loop. A small gate bounds how
// many hashes run at once and how many may wait; beyond that a request is refused with 503 instead of queueing without limit.
const MAX_HASHING = 4, MAX_WAITING = 32;
let hashing = 0; const waiting = [];
async function gate(fn) {
  if (hashing >= MAX_HASHING) {
    if (waiting.length >= MAX_WAITING) throw new AppError("The server is busy. Try again in a moment.", 503, "busy");
    await new Promise((r) => waiting.push(r));
  } else hashing++;
  try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else hashing--; }
}
const scryptAsync = (pw, salt) => gate(() => new Promise((res, rej) => scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k)))));

/** Synchronous variant for CLI, first-run setup and tests only. Request handlers use hashPasswordAsync. */
export function hashPassword(pw) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${scryptSync(pw, salt, 64).toString("hex")}`;
}
export async function hashPasswordAsync(pw) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${(await scryptAsync(pw, salt)).toString("hex")}`;
}
async function verifyPassword(pw, stored) {
  const [alg, salt, hash] = stored.split("$");
  if (alg !== "scrypt") return false;
  const a = await scryptAsync(pw, Buffer.from(salt, "hex")), b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
const DUMMY = `scrypt$${"00".repeat(16)}$${"00".repeat(64)}`;

export function createUser(db, { username, name, role, password }, passHash) {
  need(typeof username === "string" && /^[a-z0-9._-]{3,32}$/.test(username), "username: 3-32 chars of a-z 0-9 . _ -");
  need(ROLES.includes(role), `role must be one of ${ROLES.join(", ")}`);
  need(typeof password === "string" && password.length >= 10, "Password must be at least 10 characters");
  need(typeof name === "string" && name.trim(), "name is required");
  try {
    return Number(db.prepare("INSERT INTO users (username, name, role, pass_hash) VALUES (?, ?, ?, ?)").run(username, name.trim(), role, passHash ?? hashPassword(password)).lastInsertRowid);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new AppError("Username already exists", 409, "conflict");
    throw e;
  }
}

const sha = (t) => createHash("sha256").update(t).digest("hex");

// Login throttling lives in the database so it survives restarts and is shared by every process. Only failures are stored.
// Limits within a 15 minute window: 5 per username, 20 per client address, 300 for the whole hotel. Rows older than a day are
// pruned on every failure and a throttled request stores nothing, so the table stays bounded however many names are tried.
const WINDOW_MS = 900_000;
export const LOGIN_LIMITS = { user: 5, ip: 20, global: 300 };
const normUser = (u) => String(u ?? "").toLowerCase().slice(0, 64);

function checkThrottle(db, user, ip, now) {
  const since = now - WINDOW_MS;
  const n = (col, v) => db.prepare(`SELECT COUNT(*) c FROM login_failures WHERE ts > ? AND ${col} = ?`).get(since, v).c;
  const global = db.prepare("SELECT COUNT(*) c FROM login_failures WHERE ts > ?").get(since).c;
  if (n("username", user) >= LOGIN_LIMITS.user || n("ip", ip) >= LOGIN_LIMITS.ip || global >= LOGIN_LIMITS.global)
    throw new AppError("Too many failed attempts. Try again in 15 minutes.", 429, "throttled");
}
function recordFailure(db, user, ip, now) {
  db.prepare("INSERT INTO login_failures (ts, username, ip) VALUES (?, ?, ?)").run(now, user, ip);
  db.prepare("DELETE FROM login_failures WHERE ts < ?").run(now - 86_400_000);
  const c = db.prepare("SELECT COUNT(*) c FROM login_failures WHERE ts > ? AND username = ?").get(now - WINDOW_MS, user).c;
  if (c === LOGIN_LIMITS.user) {
    audit(db, null, "auth.lockout", "user", user, `${c} failed sign-ins from ${ip || "unknown address"}`);
    notifyOwner(db, "Security alert: sign-in locked", `The account "${user}" was locked for 15 minutes after ${c} failed sign-ins (last from ${ip || "an unknown address"}). If this was not you or your staff, someone may be guessing passwords.`);
  }
  // hotel-wide flood: warn once when the whole-hotel limit is reached, not on every later failure
  const total = db.prepare("SELECT COUNT(*) c FROM login_failures WHERE ts > ?").get(now - WINDOW_MS).c;
  if (total === LOGIN_LIMITS.global) {
    audit(db, null, "auth.flood", "hotel", "", `${total} failed sign-ins in 15 minutes; all sign-ins are paused`);
    notifyOwner(db, "Security alert: sign-ins paused", `${total} failed sign-ins in 15 minutes. All sign-ins are paused until the window passes. This looks like an automated attack.`);
  }
}

export async function login(db, username, password, ip = "", otp = "", userAgent = "") {
  const uname = normUser(username), now = Date.now();
  checkThrottle(db, uname, ip, now);
  const u = db.prepare("SELECT * FROM users WHERE username = ? AND active = 1").get(String(username ?? ""));
  const ok = await verifyPassword(String(password ?? ""), u ? u.pass_hash : DUMMY) && !!u;
  if (!ok) { recordFailure(db, uname, ip, now); throw new AppError("Wrong username or password", 401, "unauthorized"); }
  if (u.totp_enabled) {
    if (!otp) throw new AppError("Enter the 6-digit code from your authenticator app", 401, "otp_required");
    if (!verifyTotp(u.totp_secret, otp)) { recordFailure(db, uname, ip, now); throw new AppError("That authentication code is not valid", 401, "bad_otp"); }
  }
  db.prepare("DELETE FROM login_failures WHERE username = ?").run(uname);
  const token = randomBytes(32).toString("hex");
  const ua = String(userAgent ?? "").slice(0, 200);
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)").run(sha(token), u.id, now + SESSION_MS, now, now, ip, ua);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
  noteDevice(db, u, ip, ua, now);
  const cr = u.role_id ? db.prepare("SELECT name, permissions FROM roles WHERE id = ?").get(u.role_id) : null;
  return { token, user: { id: u.id, username: u.username, name: u.name, role: u.role, role_name: cr?.name ?? null, perms: cr ? JSON.parse(cr.permissions) : null, must_change_password: !!u.must_change_password } };
}

const SESSION_MS = 12 * 3600000;
const idleMs = () => Math.max(5, Number(process.env.SESSION_IDLE_MINUTES ?? 480)) * 60000;

/** Remember the browser (by user-agent) and warn when a user signs in from one they have not used before. The first device is never flagged. */
function noteDevice(db, u, ip, ua, now) {
  const fp = sha(ua || "unknown").slice(0, 32);
  const seen = db.prepare("SELECT 1 FROM known_devices WHERE user_id = ? AND fingerprint = ?").get(u.id, fp);
  const any = db.prepare("SELECT 1 FROM known_devices WHERE user_id = ?").get(u.id);
  if (seen) { db.prepare("UPDATE known_devices SET last_seen = ?, ip = ? WHERE user_id = ? AND fingerprint = ?").run(now, ip, u.id, fp); return; }
  db.prepare("INSERT INTO known_devices (user_id, fingerprint, first_seen, last_seen, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)").run(u.id, fp, now, now, ip, ua);
  db.prepare("DELETE FROM known_devices WHERE user_id = ? AND fingerprint NOT IN (SELECT fingerprint FROM known_devices WHERE user_id = ? ORDER BY last_seen DESC LIMIT 20)").run(u.id, u.id);
  if (!any) return;
  audit(db, u.id, "auth.new_device", "user", u.id, `${deviceLabel(ua)} from ${ip || "unknown address"}`);
  if (u.email) {
    const hasProvider = !!db.prepare("SELECT value FROM settings WHERE key = 'message_webhook_url'").get()?.value;
    db.prepare("INSERT INTO messages (channel, to_addr, template, subject, body, status, created_at) VALUES ('email', ?, 'new_device', ?, ?, ?, ?)").run(u.email,
      "New sign-in to your hotel account", `Hello ${u.name},\n\nYour account (${u.username}) was just signed in from a device we have not seen before: ${deviceLabel(ua)}, address ${ip || "unknown"}, ${new Date(now).toISOString()}.\n\nIf this was you, no action is needed. If not, change your password now and use "Sign out everywhere" under Setup.`,
      hasProvider ? "queued" : "manual", new Date(now).toISOString());
  }
}

/** Short human label for a user-agent string, for the sessions screen and alerts. */
export function deviceLabel(ua) {
  const s = String(ua ?? "");
  const browser = /Edg\//.test(s) ? "Edge" : /OPR\/|Opera/.test(s) ? "Opera" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : s ? "Browser" : "Unknown browser";
  const os = /Windows/.test(s) ? "Windows" : /Android/.test(s) ? "Android" : /iPhone|iPad|iOS/.test(s) ? "iOS" : /Mac OS X|Macintosh/.test(s) ? "macOS" : /Linux/.test(s) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export function userForToken(db, token) {
  if (!token) return null;
  const now = Date.now(), th = sha(token);
  const row = db.prepare(
    `SELECT u.id, u.username, u.name, u.role, u.email, u.must_change_password, u.role_id, ro.name role_name, ro.permissions perms_json, s.last_seen_at
     FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN roles ro ON ro.id = u.role_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(th, now);
  if (!row) return null;
  if (row.last_seen_at > 0 && now - row.last_seen_at > idleMs()) { db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(th); return null; }
  if (now - row.last_seen_at > 60000) db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(now, th);
  const { last_seen_at, perms_json, ...user } = row;
  user.perms = perms_json ? JSON.parse(perms_json) : null; // set only for custom roles
  return user;
}
export const logout = (db, token) => db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha(token));

/** The signed-in user's own sessions. `current` marks the one making the request. */
export function listSessions(db, userId, token) {
  const cur = token ? sha(token) : "";
  return db.prepare("SELECT rowid id, token_hash, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC").all(userId, Date.now())
    .map((s) => ({ id: s.id, device: deviceLabel(s.user_agent), ip: s.ip, signed_in_at: new Date(s.created_at || Date.now()).toISOString(), last_seen_at: new Date(s.last_seen_at || s.created_at || Date.now()).toISOString(), current: s.token_hash === cur }));
}
export function revokeSession(db, userId, id) {
  const info = db.prepare("DELETE FROM sessions WHERE rowid = ? AND user_id = ?").run(Number(id), userId);
  need(info.changes === 1, "Session not found", 404, "not_found");
}
/** Sign a user out of every device. `exceptToken` keeps the caller's own session (used after a password change). */
export function revokeAllSessions(db, userId, exceptToken = null) {
  return Number(db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(userId, exceptToken ? sha(exceptToken) : "").changes);
}

export async function changePassword(db, userId, current, next, keepToken = null) {
  const u = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  need(u && await verifyPassword(String(current ?? ""), u.pass_hash), "Current password is wrong", 403, "bad_password");
  need(typeof next === "string" && next.length >= 10, "New password must be at least 10 characters");
  need(next !== current, "Choose a different password");
  db.prepare("UPDATE users SET pass_hash = ?, must_change_password = 0 WHERE id = ?").run(await hashPasswordAsync(next), userId);
  revokeAllSessions(db, userId, keepToken); // a changed password signs every other device out
}
export async function adminResetPassword(db, userId) {
  const temp = randomBytes(9).toString("base64url");
  const info = db.prepare("UPDATE users SET pass_hash = ?, must_change_password = 1 WHERE id = ?").run(await hashPasswordAsync(temp), userId);
  need(info.changes === 1, "User not found", 404, "not_found");
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  return temp;
}
export async function checkPassword(db, userId, password) {
  const u = db.prepare("SELECT pass_hash FROM users WHERE id = ?").get(userId);
  return !!u && await verifyPassword(String(password ?? ""), u.pass_hash);
}
