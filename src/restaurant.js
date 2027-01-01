// Restaurant: tables, menu, modifiers, orders, split bills and billing. "Room charge" is verified against the live in-house
// guest (room number + name) and a credit limit before anything is posted, and every posting is idempotent.
import { AppError, audit, businessDate, getSetting, int, need, tx } from "./db.js";
import { closeFolioIfSettled, createFolio, folioBalance, postCharge, postPayment, taxRuleFor } from "./billing.js";
import { postDiscount } from "./finance.js";

export function openOrder(db, user, { table_id = null, covers = 1 }) {
  return tx(db, () => {
    if (table_id !== null) {
      need(db.prepare("SELECT 1 FROM dining_tables WHERE id = ?").get(table_id), "Table not found", 404, "not_found");
      need(!db.prepare("SELECT 1 FROM orders WHERE table_id = ? AND status = 'open'").get(table_id), "Table already has an open order", 409, "conflict");
    }
    const id = Number(db.prepare("INSERT INTO orders (table_id, covers, business_date, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(table_id, int(covers, "covers", { min: 1 }), businessDate(db), user?.id ?? null, new Date().toISOString()).lastInsertRowid);
    audit(db, user?.id, "order.open", "order", id);
    return id;
  });
}

function openOrderRow(db, orderId) {
  const o = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  need(o, "Order not found", 404, "not_found");
  need(o.status === "open", `Order is ${o.status}`, 409, "conflict");
  return o;
}

export function transferTable(db, user, orderId, tableId) {
  return tx(db, () => {
    openOrderRow(db, orderId);
    need(db.prepare("SELECT 1 FROM dining_tables WHERE id = ?").get(tableId), "Table not found", 404, "not_found");
    need(!db.prepare("SELECT 1 FROM orders WHERE table_id = ? AND status = 'open'").get(tableId), "That table already has an open order", 409, "conflict");
    db.prepare("UPDATE orders SET table_id = ? WHERE id = ?").run(tableId, orderId);
    audit(db, user?.id, "order.transfer", "order", orderId, { table: tableId });
  });
}

export function addItem(db, user, orderId, { menu_item_id, qty = 1, note = "", modifier_ids = [] }) {
  return tx(db, () => {
    openOrderRow(db, orderId);
    const m = db.prepare("SELECT * FROM menu_items WHERE id = ? AND active = 1").get(menu_item_id);
    need(m, "Menu item not found or unavailable", 404, "not_found");
    need(Array.isArray(modifier_ids), "modifier_ids must be a list");
    const mods = modifier_ids.map((id) => {
      const mod = db.prepare("SELECT * FROM menu_modifiers WHERE id = ? AND menu_item_id = ?").get(id, m.id);
      need(mod, "Modifier does not belong to this item", 400);
      return { name: mod.name, price: mod.price };
    });
    const unit = m.price + mods.reduce((a, x) => a + x.price, 0);
    return Number(db.prepare("INSERT INTO order_items (order_id, menu_item_id, name, qty, unit_price, dept, note, mods, station) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(orderId, m.id, m.name + (mods.length ? ` (${mods.map((x) => x.name).join(", ")})` : ""), int(qty, "qty", { min: 1, max: 99 }), unit, m.dept, String(note).slice(0, 200), mods.length ? JSON.stringify(mods) : "", m.station).lastInsertRowid);
  });
}

export function voidItem(db, user, orderId, itemId, reason) {
  return tx(db, () => {
    openOrderRow(db, orderId);
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required to void an item");
    const info = db.prepare("UPDATE order_items SET status = 'void' WHERE id = ? AND order_id = ? AND status != 'void' AND billed_folio_id IS NULL").run(itemId, orderId);
    need(info.changes === 1, "Item not found, already void, or already billed", 404, "not_found");
    audit(db, user?.id, "order.void_item", "order_item", itemId, reason);
  });
}

/** Mark all "new" items as sent and return one ticket per station (kitchen, bar, ...). */
export function sendToKitchen(db, user, orderId) {
  return tx(db, () => {
    const o = openOrderRow(db, orderId);
    const items = db.prepare("SELECT id, name, qty, note, station FROM order_items WHERE order_id = ? AND status = 'new'").all(orderId);
    need(items.length, "Nothing new to send");
    db.prepare("UPDATE order_items SET status = 'sent' WHERE order_id = ? AND status = 'new'").run(orderId);
    const tableName = o.table_id ? db.prepare("SELECT name FROM dining_tables WHERE id = ?").get(o.table_id).name : "Takeaway";
    const stations = {};
    for (const i of items) (stations[i.station] ??= []).push(i);
    return { order_id: orderId, table: tableName, items, tickets: Object.entries(stations).map(([station, list]) => ({ station, items: list })) };
  });
}

function priceItems(db, items) {
  let subtotal = 0, tax = 0;
  for (const i of items) {
    const a = i.qty * i.unit_price;
    subtotal += a;
    const rule = taxRuleFor(db, i.dept, i.unit_price);
    tax += rule ? Math.round((a * rule.rate_bp) / 10000) : 0;
  }
  return { subtotal, tax, total: subtotal + tax };
}

export function orderDetail(db, orderId) {
  const o = db.prepare("SELECT o.*, t.name table_name FROM orders o LEFT JOIN dining_tables t ON t.id = o.table_id WHERE o.id = ?").get(orderId);
  need(o, "Order not found", 404, "not_found");
  o.items = db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id").all(orderId);
  const unbilled = o.items.filter((x) => x.status !== "void" && x.billed_folio_id == null);
  return { ...o, ...priceItems(db, unbilled), billed_items: o.items.filter((x) => x.billed_folio_id != null).length };
}

function deductStock(db, user, orderId, items) {
  for (const i of items) {
    if (!i.menu_item_id) continue;
    for (const r of db.prepare("SELECT r.stock_item_id, r.qty, s.avg_cost FROM recipes r JOIN stock_items s ON s.id = r.stock_item_id WHERE r.menu_item_id = ?").all(i.menu_item_id)) {
      const used = r.qty * i.qty;
      db.prepare("UPDATE stock_items SET qty = qty - ? WHERE id = ?").run(used, r.stock_item_id);
      db.prepare("INSERT INTO stock_moves (stock_item_id, delta, kind, unit_cost, ref, business_date, user_id, created_at) VALUES (?, ?, 'sale', ?, ?, ?, ?, ?)")
        .run(r.stock_item_id, -used, r.avg_cost, `order:${orderId}:${i.id}`, businessDate(db), user?.id ?? null, new Date().toISOString());
    }
  }
}

/**
 * tender: { type: 'cash'|'card'|'upi'|..., item_ids?: [...], service_charge?: true, discount_amount?, discount_reason? }
 *      or { type: 'room', room_number, guest_name, ... }.
 * item_ids bills only those items (split bill); the order stays open until every item is billed.
 * Room charges post to the in-house guest's main folio; everything else creates a walk-in folio that is paid and closed.
 */
export function billOrder(db, user, orderId, tender) {
  return tx(db, () => {
    openOrderRow(db, orderId);
    need(tender && typeof tender.type === "string", "tender.type is required");
    const all = db.prepare("SELECT * FROM order_items WHERE order_id = ? AND status != 'void' AND billed_folio_id IS NULL ORDER BY id").all(orderId);
    const items = Array.isArray(tender.item_ids) ? all.filter((i) => tender.item_ids.includes(i.id)) : all;
    need(items.length, "No billable items selected");
    if (Array.isArray(tender.item_ids)) need(items.length === new Set(tender.item_ids).size, "Some selected items are void, already billed or not on this order");
    const priced = priceItems(db, items);
    const scBp = tender.service_charge ? Number(getSetting(db, "service_charge_bp")) : 0;
    need(!tender.service_charge || scBp > 0, "Service charge is not configured; set service_charge_bp in settings");
    const serviceCharge = Math.round((priced.subtotal * scBp) / 10000);
    const scTax = serviceCharge ? (() => { const r = taxRuleFor(db, "service_charge", serviceCharge); return r ? Math.round((serviceCharge * r.rate_bp) / 10000) : 0; })() : 0;
    let total = priced.total + serviceCharge + scTax;

    let folioId;
    if (tender.type === "room") {
      const stay = db.prepare(
        `SELECT r.id, g.name guest, rm.number room FROM reservations r JOIN rooms rm ON rm.id = r.room_id JOIN guests g ON g.id = r.guest_id
         WHERE r.status = 'checked_in' AND rm.number = ?`).get(String(tender.room_number ?? ""));
      need(stay, "No guest is checked in to that room", 404, "no_in_house_guest");
      need(typeof tender.guest_name === "string" && tender.guest_name.trim().length >= 2 && stay.guest.toLowerCase().includes(tender.guest_name.trim().toLowerCase()),
        "Guest name does not match the room. Ask the guest to confirm their name.", 403, "guest_mismatch");
      folioId = db.prepare("SELECT id FROM folios WHERE reservation_id = ? AND status = 'open' ORDER BY id LIMIT 1").get(stay.id)?.id;
      need(folioId, "The guest's folio is closed", 409, "folio_closed");
      const limit = Number(getSetting(db, "room_charge_limit"));
      if (limit > 0 && folioBalance(db, folioId) + total > limit)
        throw new AppError(`Room charge would exceed the credit limit (${limit}). Take payment at the table instead.`, 402, "credit_limit");
    } else {
      folioId = createFolio(db, { label: `Restaurant order #${orderId}` });
    }

    const table = db.prepare("SELECT t.name FROM orders o JOIN dining_tables t ON t.id = o.table_id WHERE o.id = ?").get(orderId);
    for (const i of items)
      postCharge(db, user, { folio_id: folioId, dept: i.dept, description: `${i.name} (order #${orderId}${table ? ", " + table.name : ""})`, qty: i.qty, unit_amount: i.unit_price, ref: `order:${orderId}:${i.id}` });
    if (serviceCharge) postCharge(db, user, { folio_id: folioId, dept: "service_charge", description: `Service charge ${scBp / 100}% (optional, requested by guest)`, unit_amount: serviceCharge, ref: `order-sc:${orderId}:${items[0].id}` });
    if (tender.discount_amount) {
      postDiscount(db, user, { folio_id: folioId, description: "Restaurant discount", amount: tender.discount_amount, reason: tender.discount_reason, tax_dept: items[0].dept });
      const rule = taxRuleFor(db, items[0].dept, tender.discount_amount);
      total -= tender.discount_amount + (rule ? Math.round((tender.discount_amount * rule.rate_bp) / 10000) : 0);
    }
    db.prepare(`UPDATE order_items SET billed_folio_id = ? WHERE id IN (${items.map(() => "?").join(",")})`).run(folioId, ...items.map((i) => i.id));
    deductStock(db, user, orderId, items);

    let invoice = null;
    if (tender.type !== "room") {
      postPayment(db, user, { folio_id: folioId, method: tender.type, amount: folioBalance(db, folioId), ref: `order-pay:${orderId}:${items[0].id}` });
      invoice = closeFolioIfSettled(db, folioId);
    }
    const remaining = db.prepare("SELECT COUNT(*) c FROM order_items WHERE order_id = ? AND status != 'void' AND billed_folio_id IS NULL").get(orderId).c;
    if (remaining === 0) db.prepare("UPDATE orders SET status = 'paid', folio_id = ?, tender = ? WHERE id = ?").run(folioId, tender.type, orderId);
    audit(db, user?.id, "order.bill", "order", orderId, { tender: tender.type, total, folio: folioId, items: items.length, split: remaining > 0 });
    return { order_id: orderId, folio_id: folioId, total, tax: priced.tax + scTax, service_charge: serviceCharge, tender: tender.type, invoice_no: invoice, order_closed: remaining === 0, items_remaining: remaining };
  });
}

export function voidOrder(db, user, orderId, reason) {
  return tx(db, () => {
    openOrderRow(db, orderId);
    need(typeof reason === "string" && reason.trim().length >= 3, "A reason is required to void an order");
    need(!db.prepare("SELECT 1 FROM order_items WHERE order_id = ? AND billed_folio_id IS NOT NULL").get(orderId), "Part of this order is already billed; void the remaining items instead", 409, "conflict");
    db.prepare("UPDATE order_items SET status = 'void' WHERE order_id = ?").run(orderId);
    db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").run(orderId);
    audit(db, user?.id, "order.void", "order", orderId, reason);
  });
}

// ---- stock ----
export function createStockItem(db, user, { name, unit = "unit", reorder_level = 0 }) {
  need(typeof name === "string" && name.trim(), "name is required");
  try {
    const id = Number(db.prepare("INSERT INTO stock_items (name, unit, reorder_level) VALUES (?, ?, ?)").run(name.trim(), unit, Number(reorder_level) || 0).lastInsertRowid);
    audit(db, user?.id, "stock.create", "stock_item", id);
    return id;
  } catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("Stock item already exists", 409, "conflict"); throw e; }
}
export function stockMove(db, user, itemId, { kind, qty, unit_cost = 0, ref = "" }) {
  return tx(db, () => {
    const s = db.prepare("SELECT * FROM stock_items WHERE id = ?").get(itemId);
    need(s, "Stock item not found", 404, "not_found");
    need(["purchase", "wastage", "adjustment"].includes(kind), "kind: purchase | wastage | adjustment");
    const q = Number(qty);
    need(Number.isFinite(q) && q !== 0, "qty must be a non-zero number");
    need(kind === "adjustment" || q > 0, "qty must be positive for purchases and wastage");
    const delta = kind === "wastage" ? -q : q;
    let avg = s.avg_cost;
    if (kind === "purchase") {
      const cost = int(unit_cost, "unit_cost");
      const newQty = s.qty + q;
      avg = newQty > 0 ? Math.round((Math.max(s.qty, 0) * s.avg_cost + q * cost) / (Math.max(s.qty, 0) + q)) : cost;
    }
    db.prepare("UPDATE stock_items SET qty = qty + ?, avg_cost = ? WHERE id = ?").run(delta, avg, itemId);
    db.prepare("INSERT INTO stock_moves (stock_item_id, delta, kind, unit_cost, ref, business_date, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(itemId, delta, kind, kind === "purchase" ? unit_cost : avg, String(ref).slice(0, 100), businessDate(db), user?.id ?? null, new Date().toISOString());
    audit(db, user?.id, `stock.${kind}`, "stock_item", itemId, { delta });
    return { qty: s.qty + delta, avg_cost: avg };
  });
}
export function setRecipe(db, user, menuItemId, lines) {
  return tx(db, () => {
    need(db.prepare("SELECT 1 FROM menu_items WHERE id = ?").get(menuItemId), "Menu item not found", 404, "not_found");
    need(Array.isArray(lines), "lines must be a list of { stock_item_id, qty }");
    db.prepare("DELETE FROM recipes WHERE menu_item_id = ?").run(menuItemId);
    for (const l of lines) {
      need(db.prepare("SELECT 1 FROM stock_items WHERE id = ?").get(l.stock_item_id) && Number(l.qty) > 0, "Invalid recipe line");
      db.prepare("INSERT INTO recipes (menu_item_id, stock_item_id, qty) VALUES (?, ?, ?)").run(menuItemId, l.stock_item_id, Number(l.qty));
    }
    audit(db, user?.id, "recipe.set", "menu_item", menuItemId);
  });
}
export function stockReport(db, from, to) {
  const items = db.prepare("SELECT *, qty <= reorder_level AS low FROM stock_items ORDER BY name").all();
  const cogs = db.prepare("SELECT COALESCE(SUM(-delta * unit_cost), 0) v FROM stock_moves WHERE kind = 'sale' AND business_date BETWEEN ? AND ?").get(from, to).v;
  const wastage = db.prepare("SELECT COALESCE(SUM(-delta * unit_cost), 0) v FROM stock_moves WHERE kind = 'wastage' AND business_date BETWEEN ? AND ?").get(from, to).v;
  return { items, cost_of_goods_sold: Math.round(cogs), wastage_cost: Math.round(wastage), negative_stock: items.filter((i) => i.qty < 0).map((i) => i.name) };
}
