// Ledger roll-forward (#23): for any business date, opening + movements = closing, for the folio balances and for the city ledger,
// computed from posted lines and receivables by business date (not from "now"). Leaf module: db.js only.
import { addDays } from "./db.js";

const folioBalanceAsOf = (db, d) => db.prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'charge' THEN amount + tax ELSE -amount END), 0) b FROM folio_lines WHERE business_date <= ?").get(d).b;
const cityAsOf = (db, d) => db.prepare("SELECT COALESCE((SELECT SUM(amount) FROM ar_entries WHERE issued_on <= ?), 0) - COALESCE((SELECT SUM(amount) FROM ar_payments WHERE business_date <= ?), 0) b").get(d, d).b;

export function rollForward(db, date) {
  const prev = addDays(date, -1);
  const day = (where) => db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind = 'charge' THEN amount + tax ELSE amount END), 0) s FROM folio_lines WHERE business_date = ? AND ${where}`).get(date).s;
  const charges = day("kind = 'charge'"), toCity = day("kind = 'payment' AND method = 'city_ledger'"), payments = day("kind = 'payment' AND COALESCE(method, '') != 'city_ledger'");
  const f = { opening: folioBalanceAsOf(db, prev), charges, payments, to_city: toCity, closing: folioBalanceAsOf(db, date) };
  const received = db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM ar_payments WHERE business_date = ?").get(date).s;
  const inCity = db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM ar_entries WHERE issued_on = ?").get(date).s;
  const c = { opening: cityAsOf(db, prev), in: inCity, received, closing: cityAsOf(db, date) };
  const folioOk = f.opening + f.charges - f.payments - f.to_city === f.closing, cityOk = c.opening + c.in - c.received === c.closing, tie = f.to_city === c.in;
  return { date, folios: f, city: c, total: { opening: f.opening + c.opening, closing: f.closing + c.closing }, ok: folioOk && cityOk && tie, folio_ok: folioOk, city_ok: cityOk, transfers_tie: tie };
}
/** Closing balances to store when the night audit closes a date. */
export const closingBalances = (db, date) => ({ folios: folioBalanceAsOf(db, date), city: cityAsOf(db, date) });
