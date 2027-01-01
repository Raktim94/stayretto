// Metasearch price-and-availability feed (#33). A generic JSON or XML document of rates, availability and stay restrictions per room type and night,
// read with the hotel's own feed token. It is NOT a Google Hotel Ads feed: Google requires its own formats, a partner account and certification.
// This document has never been loaded by Google or any metasearch engine; it is the data such an integration needs, nothing more.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, audit, businessDate, getSetting, int, need, setSetting } from "./db.js";
import { ratesSnapshot } from "./channels.js";

export const NOTICE = "Generic price and availability feed. Not tested against Google Hotel Ads or any metasearch engine.";

/** Create or replace the feed token (the old one stops working at once). */
export function rotateMetasearchToken(db, user) {
  const token = randomBytes(24).toString("hex");
  setSetting(db, "metasearch_token", token);
  audit(db, user?.id, "metasearch.token", "setting", "metasearch_token", { rotated: true });
  return { token };
}
export function disableMetasearch(db, user) { setSetting(db, "metasearch_token", ""); audit(db, user?.id, "metasearch.disable", "setting", "metasearch_token"); return { ok: true }; }

const esc = (v) => String(v).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);

export function metasearchFeed(db, token, { format = "json", from, days = 90 } = {}) {
  const want = getSetting(db, "metasearch_token");
  const a = Buffer.from(String(token ?? "")), b = Buffer.from(String(want ?? ""));
  if (!want || a.length !== b.length || !timingSafeEqual(a, b)) throw new AppError("Feed not found", 404, "not_found");
  need(["json", "xml"].includes(format), "format: json | xml");
  const n = int(days, "days", { min: 1, max: 365 });
  const snap = ratesSnapshot(db, from ?? businessDate(db), n);
  const doc = { notice: NOTICE, generated_at: new Date().toISOString(), hotel: { name: getSetting(db, "hotel_name"), address: getSetting(db, "hotel_address"), phone: getSetting(db, "hotel_phone"), email: getSetting(db, "hotel_email") },
    currency: snap.currency, from: snap.from, to: snap.to, price_unit: "minor units of the currency (for example cents), per room per night, before any promotion", room_types: snap.room_types.map((t) => ({
      id: t.room_type_id, name: t.room_type, included_adults: t.included_adults, included_children: t.included_children, extra_adult_rate: t.extra_adult_rate, extra_child_rate: t.extra_child_rate,
      nights: t.nights.map((x) => ({ date: x.date, price: x.rate, available: x.available, min_los: x.min_los, max_los: x.max_los, closed_to_arrival: !!x.cta, closed_to_departure: !!x.ctd, stop_sell: !!x.stop_sell })) })) };
  if (format === "json") return doc;
  const xml = [`<?xml version="1.0" encoding="UTF-8"?>`, `<!-- ${esc(NOTICE)} -->`, `<feed generated_at="${esc(doc.generated_at)}" currency="${esc(doc.currency)}" from="${doc.from}" to="${doc.to}">`,
    `<hotel><name>${esc(doc.hotel.name)}</name><address>${esc(doc.hotel.address)}</address><phone>${esc(doc.hotel.phone)}</phone><email>${esc(doc.hotel.email)}</email></hotel>`];
  for (const t of doc.room_types) {
    xml.push(`<room_type id="${t.id}" name="${esc(t.name)}" included_adults="${t.included_adults}" included_children="${t.included_children}" extra_adult_rate="${t.extra_adult_rate}" extra_child_rate="${t.extra_child_rate}">`);
    for (const x of t.nights) xml.push(`<night date="${x.date}" price="${x.price}" available="${x.available}" min_los="${x.min_los ?? ""}" max_los="${x.max_los ?? ""}" closed_to_arrival="${x.closed_to_arrival}" closed_to_departure="${x.closed_to_departure}" stop_sell="${x.stop_sell}"/>`);
    xml.push("</room_type>");
  }
  xml.push("</feed>");
  return { __xml: xml.join("\n") + "\n" };
}
