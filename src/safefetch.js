// Outbound HTTP for calendar feeds and webhooks (#9). A staff-entered URL must never reach the server's own network:
// the host is resolved here, every address is checked, the request connects to the checked address (so DNS cannot change
// between check and use), redirects are followed by hand and re-checked, and size and time are capped.
// Set ALLOW_PRIVATE_URLS=1 only for an on-premises integration that must live on the local network.
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { AppError } from "./db.js";

const MAX_BYTES = 2_000_000, MAX_REDIRECTS = 3, TIMEOUT_MS = 18_000;

/** True for loopback, private, link-local (incl. cloud metadata 169.254.169.254), CGNAT, multicast, reserved and IPv6 equivalents. */
export function isPrivateAddress(ip) {
  if (isIP(ip) === 6) {
    const a = ip.toLowerCase();
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    const hexMapped = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) { const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16); return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
    return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || a.startsWith("64:ff9b:") || a.startsWith("2001:db8");
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && p[2] === 0) || (a === 198 && (b === 18 || b === 19));
}

const allowPrivate = () => process.env.ALLOW_PRIVATE_URLS === "1";

/** Cheap syntax check for use when a URL is saved: scheme, no credentials, and literal private IPs refused. DNS is checked at fetch time. */
export function checkUrlSyntax(raw, what = "URL") {
  let u;
  try { u = new URL(String(raw)); } catch { throw new AppError(`${what} is not a valid address`); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new AppError(`${what} must start with http:// or https://`);
  if (u.username || u.password) throw new AppError(`${what} must not contain a user name or password`);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate() && (isIP(host) ? isPrivateAddress(host) : /^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)))
    throw new AppError(`${what} points at a private or internal address, which is not allowed`, 400, "blocked_address");
  return u;
}

async function resolveSafe(host) {
  const bare = host.replace(/^\[|\]$/g, "");
  const addrs = isIP(bare) ? [{ address: bare, family: isIP(bare) }] : await lookup(bare, { all: true });
  if (!addrs.length) throw new AppError("Address could not be resolved", 502, "unresolved");
  if (!allowPrivate() && addrs.some((a) => isPrivateAddress(a.address))) throw new AppError("URL resolves to a private or internal address, which is not allowed", 400, "blocked_address");
  return addrs[0];
}

function once(u, addr, init, deadline) {
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, {
      method: init.method ?? "GET", headers: init.headers, servername: isIP(u.hostname) ? undefined : u.hostname,
      lookup: (_h, _o, cb) => cb(null, addr.address, addr.family), timeout: Math.max(1, deadline - Date.now()),
    }, (res) => {
      const chunks = []; let size = 0;
      res.on("data", (c) => { size += c.length; if (size > MAX_BYTES) { req.destroy(new AppError("Response is too large", 502, "too_large")); return; } chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new AppError("The other server took too long to answer", 504, "timeout")));
    req.on("error", reject);
    req.end(init.body);
  });
}

/** fetch-compatible subset: resolves to { ok, status, text() }. */
export async function safeFetch(url, init = {}) {
  const deadline = Date.now() + TIMEOUT_MS;
  let u = checkUrlSyntax(url);
  for (let hop = 0; ; hop++) {
    const r = await once(u, await resolveSafe(u.hostname), init, deadline);
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      if (hop >= MAX_REDIRECTS) throw new AppError("Too many redirects", 502, "redirects");
      u = checkUrlSyntax(new URL(r.headers.location, u).href, "Redirect target");
      continue;
    }
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body };
  }
}
