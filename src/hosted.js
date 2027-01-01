// Multi-hotel hosting foundation: one SQLite file per hotel (tenant), selected by sub-domain. Tenants are fully isolated
// (no shared tables), each can be backed up and restored on its own, and a noisy tenant cannot corrupt another.
// This is the data-isolation layer only. Sign-up, billing, plan limits and an admin console are NOT part of it.
import { tenantSlugs } from "./tenant.js";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { AppError, audit, getSetting, need, openDb, setSetting } from "./db.js";
import { createUser } from "./auth.js";

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const RESERVED = new Set(["www", "admin", "api", "app", "mail", "status", "static", "assets"]);

export function tenantPath(dir, slug) {
  if (!SLUG.test(slug) || RESERVED.has(slug)) throw new AppError("Invalid hotel address", 400, "bad_slug");
  return join(dir, `${slug}.db`);
}

export function provisionTenant(dir, slug, { hotelName, ownerPassword, ownerUser = "owner", currency = "USD" }) {
  const path = tenantPath(dir, slug);
  if (existsSync(path)) throw new AppError("That hotel address is taken", 409, "conflict");
  mkdirSync(dir, { recursive: true });
  const db = openDb(path);
  setSetting(db, "hotel_name", hotelName);
  setSetting(db, "currency", currency);
  createUser(db, { username: ownerUser, name: "Owner", role: "owner", password: ownerPassword });
  return db;
}

const QUOTA_KEYS = { rooms: "quota_rooms", users: "quota_users", storage_mb: "quota_storage_mb" };
export const quotasOf = (db) => ({ rooms: Number(getSetting(db, "quota_rooms")) || null, users: Number(getSetting(db, "quota_users")) || null, storage_mb: Number(getSetting(db, "quota_storage_mb")) || null });
const usedBytes = (db) => db.prepare("PRAGMA page_count").get().page_count * db.prepare("PRAGMA page_size").get().page_size;
/** True when the hotel's database is larger than its storage limit (writes are then refused; reads still work). */
export const overStorage = (db) => { const q = Number(getSetting(db, "quota_storage_mb")); return q > 0 && usedBytes(db) > q * 1048576; };

/** Operator API (hosted mode, base domain only, PROVISION_TOKEN bearer). Returns undefined when the path is not an admin path. */
export function adminRoute(pool, method, path, body, authHeader) {
  const token = process.env.PROVISION_TOKEN;
  if (!path.startsWith("/api/admin/") || !token || token.length < 24) return undefined;
  const given = Buffer.from(String(authHeader ?? "").replace(/^Bearer /i, "")), want = Buffer.from(token);
  if (given.length !== want.length || !timingSafeEqual(given, want)) throw new AppError("Operator token required", 401, "unauthorized");
  const num = (v, name) => { if (v === null || v === "" || v === undefined) return ""; need(Number.isFinite(Number(v)) && Number(v) > 0, `${name} must be a positive number or null`); return String(Number(v)); };
  const setQuotas = (db, q) => {
    const before = quotasOf(db), changed = {};
    for (const [k, key] of Object.entries(QUOTA_KEYS)) if (k in q) { setSetting(db, key, num(q[k], k)); changed[k] = q[k] ?? null; }
    audit(db, null, "tenant.quota", "settings", "quota", { before, after: quotasOf(db) });
    return quotasOf(db);
  };
  if (path === "/api/admin/tenants" && method === "GET") {
    return { tenants: readdirSync(pool.dir).filter((f) => f.endsWith(".db")).map((f) => f.slice(0, -3)).sort().map((slug) => {
      const db = pool.getBySlug(slug);
      return { slug, hotel_name: getSetting(db, "hotel_name"), rooms: db.prepare("SELECT COUNT(*) c FROM rooms").get().c, users: db.prepare("SELECT COUNT(*) c FROM users WHERE active = 1").get().c, storage_mb: Math.round(statSync(tenantPath(pool.dir, slug)).size / 1048.576) / 1000, quotas: quotasOf(db) };
    }) };
  }
  if (path === "/api/admin/tenants" && method === "POST") {
    need(body && typeof body.hotel_name === "string" && body.hotel_name.trim(), "hotel_name is required");
    need(typeof body.owner_password === "string" && body.owner_password.length >= 10, "owner_password must be at least 10 characters");
    const q = body.quotas ?? {}; for (const k of Object.keys(QUOTA_KEYS)) if (k in q) num(q[k], k);
    const db = provisionTenant(pool.dir, String(body.slug ?? ""), { hotelName: body.hotel_name.trim().slice(0, 120), ownerPassword: body.owner_password, currency: String(body.currency ?? "USD").toUpperCase().slice(0, 3) });
    try { audit(db, null, "tenant.provision", "hotel", String(body.slug), {}); setQuotas(db, q); } finally { db.close(); }
    return { slug: body.slug, hotel_address: `${body.slug}.${pool.base}` };
  }
  const m = /^\/api\/admin\/tenants\/([^/]+)\/quota$/.exec(path);
  if (m && method === "PUT") { const db = pool.getBySlug(decodeURIComponent(m[1])); return { quotas: setQuotas(db, body ?? {}) }; }
  throw new AppError("Not found", 404, "not_found");
}

export class TenantPool {
  constructor(dir, baseDomain, max = 200) { this.dir = dir; this.base = baseDomain.toLowerCase(); this.max = max; this.cache = new Map(); }
  slugFor(host) {
    const h = String(host ?? "").toLowerCase().split(":")[0];
    if (!h.endsWith("." + this.base)) return null;
    return h.slice(0, -(this.base.length + 1)) || null;
  }
  get(host) { return this.getBySlug(this.slugFor(host)); }
  getBySlug(slug) {
    if (!slug) throw new AppError("Unknown hotel", 404, "unknown_tenant");
    if (this.cache.has(slug)) { const d = this.cache.get(slug); this.cache.delete(slug); this.cache.set(slug, d); return d; }
    const path = tenantPath(this.dir, slug);
    if (!existsSync(path)) throw new AppError("Unknown hotel", 404, "unknown_tenant");
    const db = openDb(path);
    tenantSlugs.set(db, slug);
    this.cache.set(slug, db);
    if (this.cache.size > this.max) { const [oldSlug, oldDb] = this.cache.entries().next().value; oldDb.close(); this.cache.delete(oldSlug); }
    return db;
  }
  /** Per-hotel request budget (token bucket) so one busy or abusive hotel cannot starve the rest. TENANT_RPM requests per minute, default 1200. */
  allow(host, now = Date.now(), rpm = Number(process.env.TENANT_RPM ?? 1200)) {
    const slug = this.slugFor(host) ?? "?";
    this.buckets ??= new Map();
    let b = this.buckets.get(slug);
    if (!b) { b = { tokens: rpm, at: now }; this.buckets.set(slug, b); if (this.buckets.size > this.max * 2) this.buckets.delete(this.buckets.keys().next().value); }
    b.tokens = Math.min(rpm, b.tokens + ((now - b.at) / 60000) * rpm); b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1; return true;
  }
  closeAll() { for (const d of this.cache.values()) { try { d.close(); } catch { /* already closed */ } } this.cache.clear(); }
}
