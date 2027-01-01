import { createServer } from "node:http";
import { readFile, rm, stat } from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import { join, normalize, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AppError, openDb } from "./db.js";
import { dispatch } from "./api.js";
import "./routes2.js";
import { userForToken } from "./auth.js";
import { encryptFile, runBackup, scratchDir } from "./backup.js";
import { flushMessages } from "./messages.js";
import { flushOutbox, syncIcalFeeds } from "./channels.js";
import { cancelReservation, expireHolds } from "./stays.js";
import { autoAuditTick } from "./nightaudit.js";
import { autoAssignTick } from "./roomplan.js";
import { depositTick, releaseTick } from "./groups.js";
import { scheduleTick } from "./schedule.js";
import { enforceDeposits } from "./policy.js";
import { encryptExisting, piiEnabled, purgeIdData } from "./pii.js";
import { getSetting } from "./db.js";
import { TenantPool, adminRoute, overStorage } from "./hosted.js";

const WEB = resolve(fileURLToPath(new URL("../web", import.meta.url)));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png" };
const SEC = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cache-control": "no-store",
};
/** Client address. X-Forwarded-For is read only when the direct peer is listed in TRUST_PROXY (comma list of addresses, or "loopback"),
 *  and the right-most entry that is not itself a trusted proxy wins, so a client cannot forge its own address. */
const trustList = (trust) => { const list = trust.split(",").map((x) => x.trim()).filter(Boolean); return { list, trusted: (a) => list.includes(a) || (list.includes("loopback") && (a === "127.0.0.1" || a === "::1")) }; };

/** True when the browser reached us over HTTPS: directly, or via a trusted proxy that says so in X-Forwarded-Proto. */
export function isHttps(req, trust = process.env.TRUST_PROXY ?? "") {
  if (req.socket.encrypted) return true;
  const { list, trusted } = trustList(trust);
  return list.length > 0 && trusted((req.socket.remoteAddress ?? "").replace(/^::ffff:/, "")) && String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase() === "https";
}
/** Session cookie. Secure whenever the request was HTTPS (COOKIE_SECURE=1 forces it, COOKIE_SECURE=0 turns it off for a plain-HTTP LAN install). */
let warnedProxy = false;
export function sessionCookie(token, req) {
  if (!warnedProxy && !isHttps(req) && /https/i.test(String(req.headers["x-forwarded-proto"] ?? ""))) { warnedProxy = true; console.warn("Requests arrive via an HTTPS proxy but TRUST_PROXY does not list it, so session cookies are not marked Secure. Set TRUST_PROXY (for example loopback)."); }
  const flag = process.env.COOKIE_SECURE;
  const secure = flag === "1" || (flag !== "0" && isHttps(req));
  return `hotel_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? 43200 : 0}${secure ? "; Secure" : ""}`;
}

export function clientIp(req, trust = process.env.TRUST_PROXY ?? "") {
  const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  const { list, trusted } = trustList(trust);
  const xff = req.headers["x-forwarded-for"];
  if (!list.length || !xff || !trusted(peer)) return peer;
  const hops = String(xff).split(",").map((x) => x.trim().replace(/^::ffff:/, "")).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) if (!trusted(hops[i])) return hops[i];
  return hops[0] ?? peer;
}
// The public booking page may load Cloudflare Turnstile; nothing else gets this allowance.
const TURNSTILE_CSP = SEC["content-security-policy"].replace("script-src 'self'", "script-src 'self' https://challenges.cloudflare.com").replace("connect-src 'self'", "connect-src 'self' https://challenges.cloudflare.com") + "; frame-src https://challenges.cloudflare.com";
const WEBHOOKS = new Set(["/api/webhooks/channel", "/api/webhooks/payments", "/api/webhooks/stripe", "/api/webhooks/channex"]);

const cookie = (req, name) => (req.headers.cookie ?? "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name)?.[1];

async function readRaw(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1_000_000) throw new AppError("Request too large", 413, "too_large"); chunks.push(c); }
  return Buffer.concat(chunks).toString("utf8");
}

/** `source` is either a database or a TenantPool (hosted mode, one database per hotel chosen by host name). */
export function createApp(source) {
  const dbFor = (req) => (source instanceof TenantPool ? source.get(req.headers.host) : source);
  return async (req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (status, body, headers = {}) => {
      const merged = { ...SEC, ...(isHttps(req) && { "strict-transport-security": "max-age=15552000" }), ...headers };
      for (const k of Object.keys(merged)) if (merged[k] == null) delete merged[k]; // null removes a default header (used to allow framing of the public booking page)
      res.writeHead(status, merged); res.end(body);
    };
    const json = (status, obj, headers) => send(status, JSON.stringify(obj), { "content-type": "application/json; charset=utf-8", ...headers });
    try {
      if ((url.pathname === "/healthz" || url.pathname === "/readyz") && (req.method === "GET" || req.method === "HEAD")) {
        // /healthz: the process is up. /readyz: the database answers (hosted mode: the tenant directory is readable). No hotel data is returned.
        if (url.pathname === "/readyz") {
          try { if (source instanceof TenantPool) { if (!existsSync(source.dir)) throw new Error("tenant directory missing"); } else source.prepare("SELECT 1").get(); }
          catch { return json(503, { status: "unavailable" }, { "cache-control": "no-store" }); }
        }
        return json(200, { status: "ok" });
      }
      const isApi = url.pathname.startsWith("/api/"), isIcal = url.pathname.startsWith("/ical/");
      if (isApi || isIcal) {
        if (source instanceof TenantPool && url.pathname.startsWith("/api/admin/")) {
          // operator API: only on the base domain itself, never on a hotel's address; absent unless PROVISION_TOKEN is set
          const onBase = String(req.headers.host ?? "").toLowerCase().split(":")[0] === source.base;
          const out = onBase ? adminRoute(source, req.method, url.pathname, req.method === "GET" ? {} : JSON.parse((await readRaw(req)) || "{}"), req.headers.authorization) : undefined;
          if (out === undefined) throw new AppError("Not found", 404, "not_found");
          return json(200, out);
        }
        if (source instanceof TenantPool && !source.allow(req.headers.host)) throw new AppError("This hotel is sending too many requests. Please slow down.", 429, "throttled");
        const db = dbFor(req);
        const mutating = req.method !== "GET" && req.method !== "HEAD";
        if (mutating && source instanceof TenantPool && url.pathname !== "/api/login" && url.pathname !== "/api/logout" && overStorage(db)) throw new AppError("This hotel has reached its storage limit. Contact the operator.", 413, "storage_quota");
        if (mutating && !WEBHOOKS.has(url.pathname) && req.headers["x-hotel-csrf"] !== "1") throw new AppError("Missing x-hotel-csrf header", 403, "csrf");
        const token = cookie(req, "hotel_session");
        const user = userForToken(db, token);
        const raw = mutating ? await readRaw(req) : "";
        let body = {};
        if (mutating && !WEBHOOKS.has(url.pathname) && raw) { try { body = JSON.parse(raw); } catch { throw new AppError("Body must be valid JSON"); } }
        const query = Object.fromEntries(url.searchParams);
        if (url.pathname === "/api/backup" && req.method === "GET") {
          if (user?.role !== "owner") throw new AppError("Only the owner can download a backup", 403, "forbidden");
          // private 0700 scratch directory, 0600 file, streamed to the client and removed afterwards; encrypted when BACKUP_PASSPHRASE is set
          const work = scratchDir(), plain = join(work, "snapshot.db"), enc = !!process.env.BACKUP_PASSPHRASE;
          let file = plain;
          try {
            db.exec(`VACUUM INTO '${plain.replace(/'/g, "''")}'`);
            if (enc) { file = join(work, "snapshot.db.enc"); encryptFile(plain, file, process.env.BACKUP_PASSPHRASE); await rm(plain); }
            const size = (await stat(file)).size;
            res.writeHead(200, { ...SEC, "content-type": "application/octet-stream", "content-length": size, "content-disposition": `attachment; filename="hotel-${new Date().toISOString().slice(0, 10)}.db${enc ? ".enc" : ""}"` });
            await new Promise((ok, fail) => { const rs = createReadStream(file); rs.on("error", fail); res.on("close", ok); rs.pipe(res); });
          } finally { await rm(work, { recursive: true, force: true }); }
          return;
        }
        const result = await dispatch({ db, user, token, body, query, raw, headers: req.headers, ip: clientIp(req) }, req.method, url.pathname);
        if (url.pathname === "/api/login" && result.token) {
          const { token: t, user: u } = result;
          return json(200, { user: u }, { "set-cookie": sessionCookie(t, req) });
        }
        if (url.pathname === "/api/logout" || url.pathname === "/api/me/sessions/revoke-all") return json(200, result, { "set-cookie": sessionCookie("", req) });
        if (result?.__html) return send(200, result.__html, { "content-type": "text/html; charset=utf-8" });
        if (result?.__csv !== undefined) return send(200, "﻿" + result.__csv, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${String(result.filename).replace(/[^\w.\-]/g, "_")}"` });
        if (result?.__xml !== undefined) return send(200, result.__xml, { "content-type": "application/xml; charset=utf-8", "cache-control": "private, max-age=300" });
        if (result?.__ical !== undefined) return send(200, result.__ical, { "content-type": "text/calendar; charset=utf-8", "cache-control": "public, max-age=300" });
        return json(200, result);
      }
      // static UI
      let decoded; try { decoded = decodeURIComponent(url.pathname); } catch { return send(400, "Bad request"); }
      let p = normalize(decoded).replace(/^(\.\.[/\\])+/, "");
      if (p === "/" || p === "\\") p = "/index.html";
      const file = join(WEB, p);
      if (file !== WEB && !file.startsWith(WEB + sep)) return send(404, "Not found");
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) return send(404, "Not found");
      let framing = {};
      if (p === "/book.html") {
        // the public booking page may be embedded in the hotel's own site, but only by the origins the hotel lists (setting embed_origins)
        let origins = ""; try { origins = String(getSetting(dbFor(req), "embed_origins") ?? "").split(/[\s,]+/).filter(Boolean).join(" "); } catch { /* unknown hotel: keep it unframeable */ }
        framing = { "content-security-policy": origins ? TURNSTILE_CSP.replace("frame-ancestors 'none'", `frame-ancestors ${origins}`) : TURNSTILE_CSP, ...(origins && { "x-frame-options": null }) };
      }
      return send(200, await readFile(file), { "content-type": TYPES[extname(file)] ?? "application/octet-stream", ...framing });
    } catch (err) {
      if (err instanceof AppError) return json(err.status, { error: err.message, code: err.code, ...(err.extra ?? {}) });
      const sqlite = /Plan limit reached/.test(err.message) ? new AppError(err.message.replace(/^.*?Plan limit/, "Plan limit"), 403, "quota") : /UNIQUE constraint failed/.test(err.message) ? new AppError("That record already exists", 409, "conflict")
        : /folio is closed|immutable|finalized|CHECK constraint/.test(err.message) ? new AppError(err.message.replace(/^.*?: /, ""), 409, "conflict") : null;
      if (sqlite) return json(sqlite.status, { error: sqlite.message, code: sqlite.code });
      console.error(err);
      return json(500, { error: "Something went wrong on the server", code: "internal" });
    }
  };
}

/** Background jobs for a single-hotel install: scheduled backup, calendar sync, message and channel queues. */
export function startJobs(db, log = console) {
  const timers = [];
  const every = (ms, fn) => { const t = setInterval(() => Promise.resolve().then(fn).catch((e) => log.error?.("job failed:", e.message)), ms); t.unref(); timers.push(t); };
  if (piiEnabled()) { try { const n = encryptExisting(db); if (n) log.log?.(`encrypted ${n} stored ID fields`); } catch (e) { log.error?.("PII encryption failed:", e.message); } }
  if (process.env.BACKUP_DIR) {
    const run = async () => { const o = await runBackup(db); if (o.ok) log.log?.(`backup written: ${o.file} (verified, restore-tested${o.encrypted ? ", encrypted" : ""}${o.offsite === true ? ", copied off-site" : o.offsite === false ? ", OFF-SITE COPY FAILED" : ""})`); else log.error?.("backup failed:", o.error); };
    setTimeout(run, 5000).unref();
    every(Number(process.env.BACKUP_INTERVAL_HOURS ?? 24) * 3600_000, run);
  }
  every(30 * 60_000, () => syncIcalFeeds(db));
  every(6 * 3600_000, () => { const d = Number(getSetting(db, "pii_retention_days") || 0); if (d >= 30) { const r = purgeIdData(db, null, d); if (r.purged) log.log?.(`retention: removed ID data of ${r.purged} guests`); } });
  every(60_000, () => channexTick(db).then((r) => { if (r.pull?.imported) log.log?.(`channex: ${r.pull.imported} booking revision(s) imported`); }));
  every(60_000, () => { const r = scheduleTick(db); if (r.reminded) log.log?.(`payment schedules: ${r.reminded} reminder(s) queued`); });
  every(60_000, () => expireHolds(db));
  every(60_000, () => { const n = enforceDeposits(db, cancelReservation); if (n) log.log?.(`cancelled ${n} booking(s) with no deposit`); });
  every(60_000, () => { const r = autoAuditTick(db); if (r.ran) log.log?.(`automatic night audit closed ${r.closed}`); });
  every(60_000, () => { const r = autoAssignTick(db); if (r.ran) log.log?.(`auto-assign: ${r.assigned.length} room(s) assigned, ${r.unassigned.length} not placed`); });
  every(60_000, () => { const r = depositTick(db); if (r.reminded || r.released) log.log?.(`group deposits: ${r.reminded} reminder(s), ${r.released} block(s) released`); });
  every(60_000, () => { const r = releaseTick(db); if (r.released) log.log?.(`group cut-off: ${r.released} block(s) released unpicked rooms`); });
  every(60_000, () => flushMessages(db));
  every(60_000, () => flushOutbox(db));
  return () => timers.forEach(clearInterval);
}

/** Create the HTTP server with sane limits, and a shutdown() that stops new connections, lets in-flight requests finish, then closes the database. */
export function startServer(source, { port = 1996, host = "127.0.0.1", stopJobs = () => {}, log = console, graceMs = 10_000 } = {}) {
  const server = createServer(createApp(source));
  server.headersTimeout = 15_000; server.requestTimeout = 30_000; server.keepAliveTimeout = 5_000; server.maxHeadersCount = 100;
  let closing = null;
  const shutdown = () => closing ??= new Promise((done) => {
    stopJobs();
    const force = setTimeout(() => { log.error?.("shutdown: forcing close after " + graceMs + " ms"); server.closeAllConnections(); }, graceMs); force.unref();
    server.close(() => { clearTimeout(force); try { source instanceof TenantPool ? source.closeAll() : source.close(); } catch { /* ignore */ } done(); });
    server.closeIdleConnections();
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({ server, shutdown })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 1996), host = process.env.HOST ?? "127.0.0.1";
  let source, stopJobsHandle = () => {};
  if (process.env.TENANT_DIR) {
    source = new TenantPool(process.env.TENANT_DIR, process.env.TENANT_BASE_DOMAIN ?? "localhost");
    console.log(`Hosted mode: one database per hotel in ${process.env.TENANT_DIR}, base domain ${process.env.TENANT_BASE_DOMAIN ?? "localhost"}`);
  } else {
    source = openDb(process.env.DB_PATH ?? "./data/hotel.db");
    stopJobsHandle = startJobs(source);
  }
  const stopJobs = source instanceof TenantPool ? () => {} : stopJobsHandle;
  startServer(source, { port, host, stopJobs }).then(({ shutdown }) => {
    console.log(`NodeDR Hotel listening on http://${host}:${port}`);
    for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => { console.log(`${sig}: finishing requests, then exiting`); shutdown().then(() => process.exit(0)); });
  });
}
