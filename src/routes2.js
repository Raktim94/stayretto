// API routes added in 0.2. Return values: plain objects become JSON; { __html } is sent as a printable page;
// { __csv, filename } as a download; { __ical } as a calendar; { __raw } routes receive the unparsed body for signature checks.
import { AppError, addDays, audit, businessDate, getSetting, int, isDate, need, setSetting, tx } from "./db.js";
import { r } from "./api.js";
import { purgeIdData, revealGuest } from "./pii.js";
import { dismissDuplicate, findDuplicates, mergeGuests } from "./guestmerge.js";
import { PERMISSIONS, PERMISSION_KEYS, adminResetPassword, permsOfRole, can, changePassword, checkPassword, listSessions, revokeAllSessions, revokeSession, ROLES } from "./auth.js";
import { newSecret, otpauthUri, verifyTotp } from "./totp.js";
import { eraseGuest, exportGuestData, guestProfile, listGuests, retentionCandidates, updateGuest } from "./guests.js";
import { markNoShow, modifyReservation, moveRoom, walkIn, getReservation } from "./stays.js";
import { createStripeLink, handleStripeWebhook, latePayments, refundStripePayment, resolveLatePayment, stripeStatus } from "./stripe.js";
import { addCompanion, consentState, listCompanions, recordConsent, removeCompanion } from "./guestdata.js";
import { addAccountRate, addLosTier, addPromo, addRatePlan, addRateRule, addRestriction, bulkEdit, listAccountRates, listBulkEdits, listLosTiers, promoUses, quote, rateGrid, removeAccountRate, removeLosTier, undoBulkEdit, updateRatePlan } from "./pricing.js";
import { bookingTerms, overrideTerms, scheduleStatus, setSchedule } from "./schedule.js";
import { arAging, closeShift, commissionReport, createAccount, createCreditNote, createPaymentRequest, currentShift, directBill, handlePaymentWebhook, openShift, postDiscount, receiveArPayment, requireShiftIfEnabled, shiftTotals } from "./finance.js";
import { postPayment } from "./billing.js";
import { defaultPolicy, policyText } from "./policy.js";
import { arStatementHtml, creditNoteHtml, fmt, invoiceHtml, kotHtml, payslipHtml, receiptHtml, registrationCardHtml } from "./docs.js";
import { assignHkTasks, createWorkOrder, generateHkTasks, listHkTasks, listLostFound, listWorkOrders, logLostFound, setDnd, updateHkTask, updateLostFound, updateWorkOrder } from "./ops.js";
import { createStockItem, setRecipe, stockMove, stockReport, transferTable } from "./restaurant.js";
import { arAgingCsv, auditCsv, creditNotesCsv, guestRegisterCsv, invoicesCsv, payrollBankCsv, paymentsCsv } from "./exports.js";
import { flash, pickupReport, sourceReport } from "./reports.js";
import { addIcalFeed, exportIcal, flushOutbox, handleChannelReservation, syncIcalFeeds } from "./channels.js";
import { flushMessages, listMessages, markSent, queuePreArrival } from "./messages.js";
import { channexTick, fetchRemote, getMapping, pullBookings, setMapping, verifyChannexWebhook } from "./channels/channex.js";
import { disableMetasearch, metasearchFeed, rotateMetasearchToken } from "./metasearch.js";
import { getPrecheckin, publicAvailability, publicBook, publicConfirm, publicQuote, submitPrecheckin } from "./public.js";
import { listPacks } from "./statutory.js";
import { listFeeTiers, removeFeeTier, setFeeTier, upgradeOffers, upgradeReservation, upsellReport } from "./upsell.js";
import { addReservationPackage, setPackageOnline, createPackage, deactivatePackage, listPackages, planPackages, removeReservationPackage, reservationPackages, setPlanPackage } from "./packages.js";
import { cancelGroup, createGroup, groupDetail, importRoomingFile, listGroups, postAttrition, setAttrition, setBlock, setDeposits, setRoutes, updateGroup } from "./groups.js";
import { groupContractHtml } from "./groupdoc.js";
import { autoAssign, connectRooms, disconnectRooms, roomConnections, setRoomFeatures } from "./roomplan.js";
import { assignRoom, dashboard, globalSearch, tapeChart } from "./dashboard.js";
import { backupHealth, runBackup } from "./backup.js";
import { canSelfApprove, cancelApproval, decide, listApprovals, onApproved, requestApproval } from "./approvals.js";
import { routes } from "./api.js";
import { bulkCreateRooms, createElement, createFloor, deleteElement, deleteFloor, deleteRoomType, getPlan, quickLayout, removeRoom, restoreRoom, updateElement, updateFloor, updateRoom, updateRoomType } from "./floorplan.js";
import { createRoom as createPlanRoom } from "./floorplan.js";

const str = (v, n, max = 200) => { need(typeof v === "string" && v.trim() && v.length <= max, `${n} is required`); return v.trim(); };

// ---- account security ----
r("POST", "/api/me/password", "any", async ({ db, user, body, token }) => { await changePassword(db, user.id, body.current, body.password, token); audit(db, user.id, "user.password_change", "user", user.id); return { ok: true }; });
r("GET", "/api/me/sessions", "any", ({ db, user, token }) => listSessions(db, user.id, token));
r("DELETE", "/api/me/sessions/:id", "any", ({ db, user, params }) => { revokeSession(db, user.id, params.id); audit(db, user.id, "session.revoke", "user", user.id); return { ok: true }; });
r("POST", "/api/me/sessions/revoke-all", "any", ({ db, user }) => { const n = revokeAllSessions(db, user.id); audit(db, user.id, "session.revoke_all", "user", user.id, `${n} sessions`); return { ok: true, revoked: n }; });
r("POST", "/api/me/email", "any", ({ db, user, body }) => {
  const e = String(body.email ?? "").trim();
  need(e === "" || (e.length <= 160 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)), "Enter a valid email address, or leave it empty to remove it");
  db.prepare("UPDATE users SET email = ? WHERE id = ?").run(e, user.id); audit(db, user.id, "user.email_change", "user", user.id); return { ok: true, email: e };
});
r("POST", "/api/users/:id/sign-out", "*", ({ db, user, params }) => { const n = revokeAllSessions(db, Number(params.id)); audit(db, user.id, "session.revoke_all", "user", params.id, `${n} sessions`); return { ok: true, revoked: n }; });
r("POST", "/api/me/2fa/setup", "any", ({ db, user }) => {
  const secret = newSecret();
  db.prepare("UPDATE users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?").run(secret, user.id);
  return { secret, uri: otpauthUri(secret, user.username, getSetting(db, "hotel_name")) };
});
r("POST", "/api/me/2fa/enable", "any", ({ db, user, body }) => {
  const u = db.prepare("SELECT totp_secret FROM users WHERE id = ?").get(user.id);
  need(u.totp_secret && verifyTotp(u.totp_secret, body.code), "That code is not valid. Check the time on your phone.", 400, "bad_otp");
  db.prepare("UPDATE users SET totp_enabled = 1 WHERE id = ?").run(user.id); audit(db, user.id, "user.2fa_enable", "user", user.id); return { enabled: true };
});
r("POST", "/api/me/2fa/disable", "any", async ({ db, user, body }) => {
  need(await checkPassword(db, user.id, body.password), "Password is wrong", 403, "bad_password");
  const u = db.prepare("SELECT totp_secret, totp_enabled FROM users WHERE id = ?").get(user.id);
  need(!u.totp_enabled || verifyTotp(u.totp_secret, body.code), "That code is not valid", 400, "bad_otp");
  db.prepare("UPDATE users SET totp_enabled = 0, totp_secret = '' WHERE id = ?").run(user.id); audit(db, user.id, "user.2fa_disable", "user", user.id); return { enabled: false };
});
r("PATCH", "/api/users/:id", "*", ({ db, user, params, body }) => tx(db, () => {
  const id = Number(params.id), u = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  need(u, "User not found", 404, "not_found");
  let roleId = u.role_id, role = body.role ?? u.role;
  const active = body.active === undefined ? u.active : body.active ? 1 : 0;
  if (body.role_id !== undefined) { // assign (or clear) a custom role; the base role then follows the custom role
    roleId = body.role_id === null ? null : Number(body.role_id);
    if (roleId !== null) { const cr = db.prepare("SELECT * FROM roles WHERE id = ?").get(roleId); need(cr, "Role not found", 404, "not_found"); role = cr.base_role; }
  } else if (body.role !== undefined) roleId = null; // picking a built-in role drops any custom role
  need(ROLES.includes(role), "Invalid role");
  if ((u.role === "owner" && role !== "owner") || (u.role === "owner" && !active))
    need(db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'owner' AND active = 1 AND id != ?").get(id).c > 0, "There must be at least one active owner", 409, "last_owner");
  db.prepare("UPDATE users SET name = ?, role = ?, role_id = ?, active = ? WHERE id = ?").run(body.name ?? u.name, role, roleId, active, id);
  if (!active) db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  audit(db, user.id, "user.update", "user", id, { from: { role: u.role, role_id: u.role_id, active: !!u.active }, to: { role, role_id: roleId, active: !!active } }); return { ok: true };
}));
// ---- approvals (four-eyes) ----
r("GET", "/api/approvals", "any", ({ db, user, query }) => listApprovals(db, user, { status: ["pending", "all", "approved", "rejected"].includes(query.status) ? query.status : "pending" }));
r("POST", "/api/approvals/:id/approve", "approve", ({ db, user, params, body }) => decide(db, user, Number(params.id), true, body.note));
r("POST", "/api/approvals/:id/reject", "approve", ({ db, user, params, body }) => decide(db, user, Number(params.id), false, body.note));
r("POST", "/api/approvals/:id/cancel", "any", ({ db, user, params }) => cancelApproval(db, user, Number(params.id)));

// ---- custom roles ----
const cleanPerms = (list) => {
  need(Array.isArray(list) && list.length > 0 && list.every((k) => PERMISSION_KEYS.includes(k)), "Choose at least one permission from the list");
  return [...new Set(list)];
};
const roleBody = (db, body, id = 0) => {
  const name = String(body.name ?? "").trim();
  need(name.length >= 2 && name.length <= 40, "Role name: 2-40 characters");
  need(!ROLES.includes(name.toLowerCase().replace(/ /g, "_")), "That name is used by a built-in role");
  need(!db.prepare("SELECT 1 FROM roles WHERE lower(name) = lower(?) AND id != ?").get(name, id), "A role with that name exists", 409, "conflict");
  need(ROLES.includes(body.base_role) && body.base_role !== "owner", "base_role must be a built-in role other than owner");
  return { name, base_role: body.base_role, permissions: cleanPerms(body.permissions) };
};
r("GET", "/api/roles", "*", ({ db }) => ({ permissions: PERMISSIONS, builtin: ROLES.map((name) => ({ name, permissions: permsOfRole(name) })),
  roles: db.prepare("SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) users FROM roles r ORDER BY name").all().map((x) => ({ ...x, permissions: JSON.parse(x.permissions) })) }));
r("POST", "/api/roles", "*", ({ db, user, body }) => {
  const b = roleBody(db, body);
  const id = Number(db.prepare("INSERT INTO roles (name, base_role, permissions, created_at) VALUES (?, ?, ?, ?)").run(b.name, b.base_role, JSON.stringify(b.permissions), new Date().toISOString()).lastInsertRowid);
  audit(db, user.id, "role.create", "role", id, b); return { id };
});
r("PUT", "/api/roles/:id", "*", ({ db, user, params, body }) => tx(db, () => {
  const old = db.prepare("SELECT * FROM roles WHERE id = ?").get(params.id); need(old, "Role not found", 404, "not_found");
  const b = roleBody(db, body, old.id);
  db.prepare("UPDATE roles SET name = ?, base_role = ?, permissions = ? WHERE id = ?").run(b.name, b.base_role, JSON.stringify(b.permissions), old.id);
  db.prepare("UPDATE users SET role = ? WHERE role_id = ?").run(b.base_role, old.id);
  audit(db, user.id, "role.update", "role", old.id, { from: { name: old.name, base_role: old.base_role, permissions: JSON.parse(old.permissions) }, to: b }); return { ok: true };
}));
r("DELETE", "/api/roles/:id", "*", ({ db, user, params }) => {
  const old = db.prepare("SELECT * FROM roles WHERE id = ?").get(params.id); need(old, "Role not found", 404, "not_found");
  need(!db.prepare("SELECT 1 FROM users WHERE role_id = ?").get(old.id), "People still have this role. Move them to another role first.", 409, "in_use");
  db.prepare("DELETE FROM roles WHERE id = ?").run(old.id); audit(db, user.id, "role.delete", "role", old.id, old); return { ok: true };
});
r("POST", "/api/users/:id/reset-password", "*", async ({ db, user, params }) => { const temp = await adminResetPassword(db, Number(params.id)); audit(db, user.id, "user.reset_password", "user", params.id); return { temporary_password: temp, note: "Shown once. The user must set a new password at next sign-in." }; });

// ---- guests ----
r("GET", "/api/guests", "guests.read", ({ db, query }) => listGuests(db, query));
r("GET", "/api/guests/retention", "*", ({ db, query }) => retentionCandidates(db, int(query.days ?? 730, "days", { min: 30 })));
r("GET", "/api/guests/duplicates", "guests", ({ db }) => findDuplicates(db));
r("POST", "/api/guests/merge", "approve", ({ db, user, body }) => mergeGuests(db, user, Number(body.keep_id), Number(body.merge_id)));
r("POST", "/api/guests/not-duplicate", "guests", ({ db, user, body }) => dismissDuplicate(db, user, Number(body.a_id), Number(body.b_id)));
r("GET", "/api/guests/:id", "guests.read", ({ db, params }) => guestProfile(db, Number(params.id)));
r("PATCH", "/api/guests/:id", "guests", ({ db, user, params, body }) => updateGuest(db, user, Number(params.id), body));
r("POST", "/api/guests/:id/reveal", "guests", ({ db, user, params, body }) => revealGuest(db, user, Number(params.id), body.purpose));
r("POST", "/api/guests/purge-id-data", "*", ({ db, user, body }) => purgeIdData(db, user, body.days));
r("GET", "/api/guests/:id/export", "*", ({ db, user, params }) => exportGuestData(db, user, Number(params.id)));
r("POST", "/api/guests/:id/erase", "*", ({ db, user, params, body }) => eraseGuest(db, user, Number(params.id), body));

// ---- booking changes ----
r("PATCH", "/api/reservations/:id", "stays", ({ db, user, params, body }) => modifyReservation(db, user, Number(params.id), { ...body, override_restrictions: !!body.override_restrictions && can(user, "folio.reverse") }));
r("POST", "/api/reservations/:id/move", "stays", ({ db, user, params, body }) => moveRoom(db, user, Number(params.id), body));
r("POST", "/api/reservations/:id/no-show", "stays", ({ db, user, params, body }) => markNoShow(db, user, Number(params.id), body));
r("POST", "/api/walk-in", "stays", ({ db, user, body }) => walkIn(db, user, body));

// ---- rates ----
r("GET", "/api/promo-codes", "rooms.read", ({ db }) => db.prepare("SELECT * FROM promo_codes ORDER BY code").all().map((p) => ({ ...p, uses: promoUses(db, p.code) })));
r("POST", "/api/promo-codes", "setup", ({ db, user, body }) => ({ id: addPromo(db, user, body) }));
r("PUT", "/api/promo-codes/:id/active", "setup", ({ db, user, params, body }) => {
  need(typeof body.active === "boolean", "active must be true or false");
  const info = db.prepare("UPDATE promo_codes SET active = ? WHERE id = ?").run(body.active ? 1 : 0, params.id); need(info.changes === 1, "Promo code not found", 404, "not_found");
  audit(db, user.id, body.active ? "promo.activate" : "promo.deactivate", "promo_code", params.id); return { ok: true };
});
r("GET", "/api/rate-plans", "rooms.read", ({ db }) => db.prepare("SELECT * FROM rate_plans ORDER BY code").all());
r("PUT", "/api/rate-plans/:id/active", "setup", ({ db, user, params, body }) => {
  const plan = db.prepare("SELECT * FROM rate_plans WHERE id = ?").get(params.id);
  need(plan, "Rate plan not found", 404, "not_found");
  need(typeof body.active === "boolean", "active must be true or false");
  db.prepare("UPDATE rate_plans SET active = ? WHERE id = ?").run(body.active ? 1 : 0, plan.id); // never deleted: bookings and history keep pointing at it
  audit(db, user.id, body.active ? "rate_plan.activate" : "rate_plan.deactivate", "rate_plan", plan.id, { code: plan.code, from: !!plan.active, to: body.active }); return { ok: true, active: body.active };
});
r("POST", "/api/rate-plans", "setup", ({ db, user, body }) => ({ id: addRatePlan(db, user, body) }));
r("GET", "/api/rate-rules", "rooms.read", ({ db }) => db.prepare("SELECT * FROM rate_rules ORDER BY room_type_id, start_date").all());
r("POST", "/api/rate-rules", "setup", ({ db, user, body }) => ({ id: addRateRule(db, user, body) }));
r("DELETE", "/api/rate-rules/:id", "setup", ({ db, user, params }) => { db.prepare("DELETE FROM rate_rules WHERE id = ?").run(params.id); audit(db, user.id, "rate_rule.delete", "rate_rule", params.id); return { ok: true }; });
r("GET", "/api/restrictions", "rooms.read", ({ db }) => db.prepare("SELECT * FROM restrictions ORDER BY room_type_id, start_date").all());
r("POST", "/api/restrictions", "setup", ({ db, user, body }) => ({ id: addRestriction(db, user, body) }));
r("DELETE", "/api/restrictions/:id", "setup", ({ db, user, params }) => { db.prepare("DELETE FROM restrictions WHERE id = ?").run(params.id); audit(db, user.id, "restriction.delete", "restriction", params.id); return { ok: true }; });
r("GET", "/api/quote", "stays.read", ({ db, query }) => { const nights = quote(db, int(query.room_type_id, "room_type_id"), query.rate_plan_id ? Number(query.rate_plan_id) : null, query.from, query.to, { adults: Number(query.adults ?? 1) || 1, children: Number(query.children ?? 0) || 0 }); return { nights, total: nights.reduce((a, n) => a + n.rate, 0) }; });

// ---- billing extras ----
r("POST", "/api/folios/:id/discount", "folio", ({ db, user, params, body }) => {
  try { return { line_id: postDiscount(db, user, { ...body, folio_id: Number(params.id) }) }; }
  catch (e) { if (e.code === "approval_required") requestApproval(db, user, "folio.discount", `Discount of ${body.amount} on folio ${params.id}: ${String(body.reason ?? "").slice(0, 80)}`, { ...body, folio_id: Number(params.id) }); throw e; }
});
r("POST", "/api/folios/:id/credit-notes", "folio.reverse", ({ db, user, params, body }) => createCreditNote(db, user, { ...body, folio_id: Number(params.id) }));
r("GET", "/api/credit-notes", "folio.read", ({ db }) => db.prepare("SELECT * FROM credit_notes ORDER BY id DESC LIMIT 200").all());
r("POST", "/api/folios/:id/direct-bill", "folio", ({ db, user, params }) => directBill(db, user, Number(params.id)));
r("POST", "/api/folios/:id/payment-requests", "folio", ({ db, user, params, body }) => ({ id: createPaymentRequest(db, user, { ...body, folio_id: Number(params.id) }) }));
r("GET", "/api/shift", "folio", ({ db, user }) => { const s = currentShift(db, user.id); return { shift: s, payments_so_far: s ? shiftTotals(db, user.id, s.opened_at, new Date().toISOString()) : [] }; });
r("POST", "/api/shift/open", "folio", ({ db, user, body }) => ({ id: openShift(db, user, body.opening_cash ?? 0) }));
r("POST", "/api/shift/close", "folio", ({ db, user, body }) => closeShift(db, user, body));
r("GET", "/api/shifts", "reports", ({ db }) => db.prepare("SELECT s.*, u.username FROM cashier_shifts s JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 100").all());

// ---- accounts / city ledger ----
r("GET", "/api/accounts", "accounts.read", ({ db }) => db.prepare("SELECT a.*, COALESCE((SELECT SUM(amount - paid) FROM ar_entries e WHERE e.account_id = a.id), 0) outstanding FROM accounts a WHERE active = 1 ORDER BY name").all());
r("POST", "/api/accounts", "accounts", ({ db, user, body }) => ({ id: createAccount(db, user, body) }));
r("GET", "/api/ar/aging", "accounts.read", ({ db }) => arAging(db));
r("POST", "/api/ar/:id/payments", "accounts", ({ db, user, params, body }) => receiveArPayment(db, user, Number(params.id), body));
r("GET", "/api/commissions", "accounts.read", ({ db, query }) => { need(isDate(query.from) && isDate(query.to), "from/to required"); return commissionReport(db, query.from, query.to); });

// ---- housekeeping & maintenance ----
r("POST", "/api/hk/generate", "hk", ({ db, user, body }) => generateHkTasks(db, user, body.date));
r("GET", "/api/hk/tasks", "rooms.read", ({ db, query }) => listHkTasks(db, { date: query.date, employee_id: query.employee_id ? Number(query.employee_id) : undefined }));
r("POST", "/api/hk/assign", "hk", ({ db, user, body }) => assignHkTasks(db, user, body.task_ids, body.employee_id));
r("PATCH", "/api/hk/tasks/:id", "hk", ({ db, user, params, body }) => updateHkTask(db, user, Number(params.id), body));
r("POST", "/api/rooms/:id/dnd", "hk", ({ db, user, params, body }) => (setDnd(db, user, Number(params.id), !!body.on), { ok: true }));
r("GET", "/api/work-orders", "rooms.read", ({ db, query }) => listWorkOrders(db, query.status));
r("POST", "/api/work-orders", "ops", ({ db, user, body }) => ({ id: createWorkOrder(db, user, body) }));
r("PATCH", "/api/work-orders/:id", "ops", ({ db, user, params, body }) => updateWorkOrder(db, user, Number(params.id), body));
r("GET", "/api/lost-found", "rooms.read", ({ db }) => listLostFound(db));
r("POST", "/api/lost-found", "ops", ({ db, user, body }) => logLostFound(db, user, body));
r("PATCH", "/api/lost-found/:id", "ops", ({ db, user, params, body }) => (updateLostFound(db, user, Number(params.id), body), { ok: true }));

// ---- restaurant extras ----
r("POST", "/api/orders/:id/transfer", "restaurant", ({ db, user, params, body }) => (transferTable(db, user, Number(params.id), body.table_id), { ok: true }));
r("PATCH", "/api/menu/:id", "restaurant", ({ db, user, params, body }) => {
  const m = db.prepare("SELECT * FROM menu_items WHERE id = ?").get(params.id);
  need(m, "Menu item not found", 404, "not_found");
  db.prepare("UPDATE menu_items SET name = ?, category = ?, price = ?, station = ?, active = ? WHERE id = ?").run(body.name ?? m.name, body.category ?? m.category, body.price === undefined ? m.price : int(body.price, "price"), body.station ?? m.station, body.active === undefined ? m.active : body.active ? 1 : 0, m.id);
  audit(db, user.id, "menu.update", "menu_item", m.id, body); return { ok: true };
});
r("POST", "/api/menu/:id/modifiers", "restaurant", ({ db, user, params, body }) => {
  need(db.prepare("SELECT 1 FROM menu_items WHERE id = ?").get(params.id), "Menu item not found", 404, "not_found");
  const id = Number(db.prepare("INSERT INTO menu_modifiers (menu_item_id, name, price) VALUES (?, ?, ?)").run(params.id, str(body.name, "name", 60), int(body.price ?? 0, "price")).lastInsertRowid);
  audit(db, user.id, "menu.modifier", "menu_item", params.id); return { id };
});
r("GET", "/api/menu/:id/modifiers", "restaurant.read", ({ db, params }) => db.prepare("SELECT * FROM menu_modifiers WHERE menu_item_id = ?").all(params.id));
r("GET", "/api/stock", "stock.read", ({ db }) => db.prepare("SELECT *, qty <= reorder_level AS low FROM stock_items ORDER BY name").all());
r("POST", "/api/stock", "stock", ({ db, user, body }) => ({ id: createStockItem(db, user, body) }));
r("POST", "/api/stock/:id/moves", "stock", ({ db, user, params, body }) => stockMove(db, user, Number(params.id), body));
r("PUT", "/api/menu/:id/recipe", "stock", ({ db, user, params, body }) => (setRecipe(db, user, Number(params.id), body.lines), { ok: true }));
r("GET", "/api/stock/report", "stock.read", ({ db, query }) => stockReport(db, query.from ?? businessDate(db), query.to ?? businessDate(db)));

// ---- staff extras ----
r("PATCH", "/api/employees/:id", "payroll", ({ db, user, params, body }) => {
  const e = db.prepare("SELECT * FROM employees WHERE id = ?").get(params.id);
  need(e, "Employee not found", 404, "not_found");
  db.prepare("UPDATE employees SET name = ?, department = ?, job_title = ?, base_amount = ?, ot_multiplier_bp = ?, active = ?, region = ?, bank_account = ?, tax_id = ?, statutory_exempt = ?, phone = ? WHERE id = ?")
    .run(body.name ?? e.name, body.department ?? e.department, body.job_title ?? e.job_title, body.base_amount === undefined ? e.base_amount : int(body.base_amount, "base_amount"), body.ot_multiplier_bp === undefined ? e.ot_multiplier_bp : int(body.ot_multiplier_bp, "ot_multiplier_bp"),
      body.active === undefined ? e.active : body.active ? 1 : 0, body.region ?? e.region, body.bank_account ?? e.bank_account, body.tax_id ?? e.tax_id, body.statutory_exempt ?? e.statutory_exempt, body.phone ?? e.phone, e.id);
  audit(db, user.id, "employee.update", "employee", e.id, Object.keys(body)); return { ok: true };
});
r("DELETE", "/api/pay-components/:id", "payroll", ({ db, user, params }) => { db.prepare("DELETE FROM pay_components WHERE id = ?").run(params.id); audit(db, user.id, "pay_component.delete", "pay_component", params.id); return { ok: true }; });
r("GET", "/api/payroll-packs", "payroll.read", ({ db }) => ({ available: listPacks().map(({ file, ...p }) => p), selected: getSetting(db, "payroll_pack"), acknowledged_draft: getSetting(db, "payroll_pack_ack") === "1", region: getSetting(db, "payroll_region") }));
r("GET", "/api/roster", "payroll.read", ({ db, query }) => db.prepare("SELECT s.*, e.name FROM shifts s JOIN employees e ON e.id = s.employee_id WHERE s.shift_date BETWEEN ? AND ? ORDER BY s.shift_date, s.start_time").all(query.from ?? businessDate(db), query.to ?? addDays(businessDate(db), 6)));
r("POST", "/api/roster", "payroll", ({ db, user, body }) => {
  need(isDate(body.shift_date) && /^\d\d:\d\d$/.test(body.start_time) && /^\d\d:\d\d$/.test(body.end_time), "shift_date, start_time (HH:MM) and end_time (HH:MM) are required");
  need(db.prepare("SELECT 1 FROM employees WHERE id = ? AND active = 1").get(body.employee_id), "Employee not found", 404, "not_found");
  try { const id = Number(db.prepare("INSERT INTO shifts (employee_id, shift_date, start_time, end_time, department) VALUES (?, ?, ?, ?, ?)").run(body.employee_id, body.shift_date, body.start_time, body.end_time, body.department ?? "").lastInsertRowid); audit(db, user.id, "roster.add", "shift", id); return { id }; }
  catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError("That shift already exists", 409, "conflict"); throw e; }
});
r("DELETE", "/api/roster/:id", "payroll", ({ db, user, params }) => { db.prepare("DELETE FROM shifts WHERE id = ?").run(params.id); audit(db, user.id, "roster.delete", "shift", params.id); return { ok: true }; });

// ---- reports, exports ----
r("GET", "/api/reports/sources", "reports", ({ db, query }) => sourceReport(db, query.from, query.to));
r("GET", "/api/reports/pickup", "reports", ({ db, query }) => pickupReport(db, query.from, query.to));
r("GET", "/api/reports/flash", "reports", ({ db, query }) => flash(db, query.date ?? businessDate(db)));
r("POST", "/api/expenses", "reports", ({ db, user, body }) => { const id = Number(db.prepare("INSERT INTO expenses (business_date, category, description, amount, user_id) VALUES (?, ?, ?, ?, ?)").run(isDate(body.business_date) ? body.business_date : businessDate(db), str(body.category, "category", 60), String(body.description ?? "").slice(0, 200), int(body.amount, "amount"), user.id).lastInsertRowid); audit(db, user.id, "expense.create", "expense", id); return { id }; });
r("GET", "/api/expenses", "reports", ({ db, query }) => db.prepare("SELECT * FROM expenses WHERE business_date BETWEEN ? AND ? ORDER BY business_date DESC, id DESC").all(query.from ?? "0000-01-01", query.to ?? "9999-12-31"));
const csvName = (n, q) => `${n}-${q.from ?? ""}${q.to ? "_" + q.to : ""}.csv`;
r("GET", "/api/exports/:name", "reports", ({ db, user, params, query }) => {
  const n = params.name;
  const map = { invoices: () => invoicesCsv(db, query.from, query.to), payments: () => paymentsCsv(db, query.from, query.to), "credit-notes": () => creditNotesCsv(db, query.from, query.to),
    "guest-register": () => guestRegisterCsv(db, query.from, query.to, false, user), "foreign-guest-register": () => guestRegisterCsv(db, query.from, query.to, true, user),
    audit: () => auditCsv(db, query.from, query.to), "ar-aging": () => arAgingCsv(arAging(db).entries), "payroll-bank": () => payrollBankCsv(db, int(query.run, "run")) };
  need(map[n], "Unknown export", 404, "not_found");
  if (n.includes("guest-register")) need(can(user, "guests") || user.role === "accountant", "Your role cannot export the guest register", 403, "forbidden");
  audit(db, user.id, "export", "export", n, query);
  return { __csv: map[n](), filename: csvName(n, query) };
});
r("GET", "/api/reports/guest-register", "guests", ({ db, user, query }) => { need(isDate(query.from) && isDate(query.to), "from/to required"); return { __csv: guestRegisterCsv(db, query.from, query.to, query.foreign === "1", user), filename: csvName("guest-register", query) }; });

// ---- printable documents ----
r("GET", "/api/documents/invoice/:id", "folio.read", ({ db, params }) => ({ __html: invoiceHtml(db, Number(params.id)) }));
r("GET", "/api/documents/receipt/:id", "folio.read", ({ db, params }) => ({ __html: receiptHtml(db, Number(params.id)) }));
r("GET", "/api/documents/credit-note/:id", "folio.read", ({ db, params }) => ({ __html: creditNoteHtml(db, Number(params.id)) }));
r("GET", "/api/documents/kot/:id", "restaurant.read", ({ db, params, query }) => ({ __html: kotHtml(db, Number(params.id), query.station) }));
r("GET", "/api/documents/registration/:id", "stays.read", ({ db, user, params }) => ({ __html: registrationCardHtml(db, Number(params.id), user) }));
r("GET", "/api/documents/payslip/:id", "payroll.read", ({ db, params }) => ({ __html: payslipHtml(db, Number(params.id)) }));
r("GET", "/api/documents/statement/:id", "accounts.read", ({ db, params }) => ({ __html: arStatementHtml(db, Number(params.id)) }));

// ---- distribution ----
r("GET", "/api/feed/metasearch", null, ({ db, query }) => metasearchFeed(db, query.token, query));
r("GET", "/api/metasearch", "channels", ({ db }) => ({ token: getSetting(db, "metasearch_token") || null }));
r("POST", "/api/metasearch/token", "channels", ({ db, user }) => rotateMetasearchToken(db, user));
r("DELETE", "/api/metasearch/token", "channels", ({ db, user }) => disableMetasearch(db, user));
r("GET", "/api/ical-feeds", "channels", ({ db }) => db.prepare("SELECT f.*, t.name room_type FROM ical_feeds f JOIN room_types t ON t.id = f.room_type_id ORDER BY f.id").all());
r("POST", "/api/ical-feeds", "channels", ({ db, user, body }) => addIcalFeed(db, user, body));
r("DELETE", "/api/ical-feeds/:id", "channels", ({ db, user, params }) => { db.prepare("DELETE FROM external_blocks WHERE source = ?").run(`ical:${params.id}`); db.prepare("DELETE FROM ical_feeds WHERE id = ?").run(params.id); audit(db, user.id, "ical.delete", "ical_feed", params.id); return { ok: true }; });
r("POST", "/api/ical/sync", "channels", async ({ db }) => ({ results: await syncIcalFeeds(db) }));
r("GET", "/ical/:token", null, ({ db, params }) => ({ __ical: exportIcal(db, params.token.replace(/\.ics$/, "")) }));
r("GET", "/api/channel/outbox", "channels", ({ db }) => db.prepare("SELECT id, kind, status, attempts, error, created_at FROM channel_outbox ORDER BY id DESC LIMIT 50").all());
r("POST", "/api/channel/flush", "channels", async ({ db }) => flushOutbox(db));
r("POST", "/api/webhooks/channel", null, ({ db, raw, headers }) => handleChannelReservation(db, raw, headers["x-signature"]));
r("GET", "/api/channex", "channels", ({ db }) => getMapping(db));
r("PUT", "/api/channex", "channels", ({ db, user, body }) => setMapping(db, user, body));
r("GET", "/api/channex/remote", "channels", async ({ db }) => fetchRemote(db));
r("POST", "/api/channex/sync", "channels", async ({ db, user, body }) => {
  if (body.resend_all) { db.prepare("DELETE FROM channex_sent").run(); audit(db, user.id, "channex.resend_all", "channex", 0); }
  return channexTick(db, { force: true });
});
r("POST", "/api/webhooks/channex", null, ({ db, raw, headers }) => {
  verifyChannexWebhook(raw, headers);
  pullBookings(db).catch(() => {}); // the webhook is only a signal; the booking is read through the API and acknowledged there
  return { ok: true };
});
r("POST", "/api/webhooks/stripe", null, ({ db, raw, headers }) => handleStripeWebhook(db, raw, headers["stripe-signature"]));
r("GET", "/api/payments/config", "folio.read", ({ db }) => stripeStatus(db));
r("GET", "/api/payments/late", "folio.read", ({ db }) => latePayments(db));
r("POST", "/api/payment-requests/:id/resolve", "folio.reverse", ({ db, user, params, body }) => resolveLatePayment(db, user, Number(params.id), body.note));
r("POST", "/api/folios/:id/stripe-link", "folio", async ({ db, user, params, body }) => createStripeLink(db, user, { folio_id: Number(params.id), amount: Number(body.amount), description: body.description }));
r("GET", "/api/folios/:id/payment-requests", "folio.read", ({ db, params }) => db.prepare("SELECT id, provider, amount, link, status, created_at, paid_at, refunded FROM payment_requests WHERE folio_id = ? ORDER BY id DESC").all(Number(params.id)));
r("POST", "/api/payment-requests/:id/refund", "folio.reverse", async ({ db, user, params, body }) => refundStripePayment(db, user, Number(params.id), { amount: Number(body.amount) }));
r("POST", "/api/webhooks/payments", null, ({ db, raw, headers }) => handlePaymentWebhook(db, raw, headers["x-signature"]));

// ---- messages ----
r("GET", "/api/messages", "messages", ({ db, query }) => listMessages(db, query.status));
r("POST", "/api/messages/:id/sent", "messages", ({ db, user, params }) => (markSent(db, user, Number(params.id)), { ok: true }));
r("POST", "/api/messages/flush", "messages", async ({ db }) => flushMessages(db));
r("POST", "/api/messages/pre-arrival", "messages", ({ db }) => queuePreArrival(db));

// ---- public (no sign-in) ----
r("GET", "/api/public/availability", null, ({ db, query }) => publicAvailability(db, query));
r("GET", "/api/public/quote", null, ({ db, query }) => publicQuote(db, query));
r("POST", "/api/public/book", null, ({ db, body, ip }) => publicBook(db, body, ip));
r("POST", "/api/public/confirm", null, ({ db, body, ip }) => publicConfirm(db, body.token, ip));
r("GET", "/api/public/precheckin", null, ({ db, query, ip }) => getPrecheckin(db, query.token, ip));
r("POST", "/api/public/precheckin", null, ({ db, body, ip }) => submitPrecheckin(db, body.token, body, ip));

// ---- floor plan: the owner chooses floors, rooms and spaces ----
r("GET", "/api/floor-plan", "rooms.read", ({ db }) => getPlan(db));
r("POST", "/api/floors", "setup", ({ db, user, body }) => ({ id: createFloor(db, user, body) }));
r("PATCH", "/api/floors/:id", "setup", ({ db, user, params, body }) => updateFloor(db, user, Number(params.id), body));
r("DELETE", "/api/floors/:id", "setup", ({ db, user, params }) => deleteFloor(db, user, Number(params.id)));
r("POST", "/api/floor-plan/rooms", "setup", ({ db, user, body }) => createPlanRoom(db, user, body));
r("POST", "/api/floor-plan/rooms/bulk", "setup", ({ db, user, body }) => bulkCreateRooms(db, user, body));
r("POST", "/api/floor-plan/quick-layout", "setup", ({ db, user, body }) => quickLayout(db, user, body));
r("PATCH", "/api/floor-plan/rooms/:id", "setup", ({ db, user, params, body }) => updateRoom(db, user, Number(params.id), body));
r("DELETE", "/api/floor-plan/rooms/:id", "setup", ({ db, user, params }) => removeRoom(db, user, Number(params.id)));
r("POST", "/api/floor-plan/rooms/:id/restore", "setup", ({ db, user, params }) => restoreRoom(db, user, Number(params.id)));
r("POST", "/api/floor-plan/elements", "setup", ({ db, user, body }) => createElement(db, user, body));
r("PATCH", "/api/floor-plan/elements/:id", "setup", ({ db, user, params, body }) => updateElement(db, user, Number(params.id), body));
r("DELETE", "/api/floor-plan/elements/:id", "setup", ({ db, user, params }) => deleteElement(db, user, Number(params.id)));
r("PATCH", "/api/room-types/:id", "setup", ({ db, user, params, body }) => updateRoomType(db, user, Number(params.id), body));
r("DELETE", "/api/room-types/:id", "setup", ({ db, user, params }) => deleteRoomType(db, user, Number(params.id)));

// ---- operations ----
r("POST", "/api/backup/run", "*", async ({ db, user }) => {
  need(process.env.BACKUP_DIR, "BACKUP_DIR is not set on the server", 503, "not_configured");
  const out = await runBackup(db, { user });
  need(out.ok, out.error, 500, "backup_failed");
  return { file: out.file, bytes: out.bytes, verified: true, restore_tested: true, encrypted: out.encrypted, offsite: out.offsite };
});
r("GET", "/api/backup/health", "*", ({ db }) => backupHealth(db));
// --- staff UI read models ---
r("GET", "/api/dashboard", "rooms.read", ({ db, user }) => dashboard(db, user));
r("GET", "/api/tape", "stays.read", ({ db, query }) => tapeChart(db, query.from, query.days));
r("GET", "/api/search", "stays.read", ({ db, user, query }) => globalSearch(db, query.q, user));
r("PUT", "/api/rooms/:id/features", "setup", ({ db, user, params, body }) => setRoomFeatures(db, user, Number(params.id), body.features ?? ""));
r("GET", "/api/room-connections", "rooms.read", ({ db }) => roomConnections(db));
r("POST", "/api/room-connections", "setup", ({ db, user, body }) => connectRooms(db, user, Number(body.a), Number(body.b)));
r("POST", "/api/room-connections/remove", "setup", ({ db, user, body }) => disconnectRooms(db, user, Number(body.a), Number(body.b)));
r("GET", "/api/guests/:id/consents", "guests.read", ({ db, params }) => consentState(db, Number(params.id)));
r("POST", "/api/guests/:id/consents", "guests", ({ db, user, params, body }) => recordConsent(db, user, Number(params.id), { purpose: body.purpose, granted: !!body.granted, source: "desk", note: body.note }));
r("GET", "/api/reservations/:id/companions", "stays.read", ({ db, params }) => listCompanions(db, Number(params.id)));
r("POST", "/api/reservations/:id/companions", "stays", ({ db, user, params, body }) => addCompanion(db, user, Number(params.id), body));
r("POST", "/api/reservations/:id/companions/remove", "stays", ({ db, user, params, body }) => removeCompanion(db, user, Number(params.id), Number(body.companion_id)));
r("GET", "/api/policy/default", "setup", ({ db }) => { const p = defaultPolicy(db); return { policy: p, text: policyText(p, fmt(db)) }; });
r("PATCH", "/api/rate-plans/:id", "setup", ({ db, user, params, body }) => updateRatePlan(db, user, Number(params.id), body));
r("GET", "/api/los-tiers", "rooms.read", ({ db }) => listLosTiers(db));
r("POST", "/api/los-tiers", "setup", ({ db, user, body }) => ({ id: addLosTier(db, user, body) }));
r("POST", "/api/los-tiers/remove", "setup", ({ db, user, body }) => removeLosTier(db, user, Number(body.id)));
r("GET", "/api/rates/grid", "rooms.read", ({ db, query }) => rateGrid(db, query.from, query.days, query.plan_id ? Number(query.plan_id) : null));
r("POST", "/api/rates/bulk", "setup", ({ db, user, body }) => {
  if (getSetting(db, "require_approval_bulk_edit") === "1" && !canSelfApprove(user)) requestApproval(db, user, "rates.bulk", `Rate edit ${body.from} to ${body.to} for ${(body.room_type_ids ?? []).length} room type(s)`, body);
  return bulkEdit(db, user, body);
});
r("GET", "/api/rates/edits", "rooms.read", ({ db }) => listBulkEdits(db));
r("POST", "/api/rates/undo", "setup", ({ db, user }) => undoBulkEdit(db, user));
r("GET", "/api/accounts/:id/rates", "accounts.read", ({ db, params }) => listAccountRates(db, Number(params.id)));
r("POST", "/api/accounts/:id/rates", "accounts", ({ db, user, params, body }) => ({ id: addAccountRate(db, user, { ...body, account_id: Number(params.id) }) }));
r("DELETE", "/api/account-rates/:id", "accounts", ({ db, user, params }) => removeAccountRate(db, user, Number(params.id)));
r("GET", "/api/reservations/:id/schedule", "stays.read", ({ db, params }) => scheduleStatus(db, db.prepare("SELECT * FROM reservations WHERE id = ?").get(Number(params.id)) ?? need(false, "Reservation not found", 404, "not_found")));
r("PUT", "/api/reservations/:id/schedule", "stays", ({ db, user, params, body }) => setSchedule(db, user, Number(params.id), body));
r("GET", "/api/reservations/:id/terms", "stays.read", ({ db, params }) => bookingTerms(db, Number(params.id)));
r("POST", "/api/reservations/:id/terms", "folio.reverse", ({ db, user, params, body }) => overrideTerms(db, user, Number(params.id), body, body.reason));
r("GET", "/api/fee-tiers", "rooms.read", ({ db }) => listFeeTiers(db));
r("POST", "/api/fee-tiers", "setup", ({ db, user, body }) => setFeeTier(db, user, body));
r("POST", "/api/fee-tiers/remove", "setup", ({ db, user, body }) => removeFeeTier(db, user, body.kind, body.time));
r("GET", "/api/reservations/:id/upgrade-offers", "stays.read", ({ db, params }) => upgradeOffers(db, Number(params.id)));
r("POST", "/api/reservations/:id/upgrade", "stays", ({ db, user, params, body }) => {
  need(body.mode !== "complimentary" || can(user, "approve"), "A complimentary upgrade needs a manager", 403, "approval_required");
  return upgradeReservation(db, user, Number(params.id), { room_type_id: Number(body.room_type_id), mode: body.mode, reason: body.reason, room_id: body.room_id == null ? undefined : Number(body.room_id) });
});
r("GET", "/api/reports/upsells", "reports", ({ db, query }) => upsellReport(db, query.from, query.to));
r("GET", "/api/packages", "rooms.read", ({ db }) => listPackages(db));
r("POST", "/api/packages", "setup", ({ db, user, body }) => createPackage(db, user, body));
r("POST", "/api/packages/:id/online", "setup", ({ db, user, params, body }) => setPackageOnline(db, user, Number(params.id), !!body.online));
r("POST", "/api/packages/:id/deactivate", "setup", ({ db, user, params }) => deactivatePackage(db, user, Number(params.id)));
r("GET", "/api/rate-plans/:id/packages", "rooms.read", ({ db, params }) => planPackages(db, Number(params.id)));
r("PUT", "/api/rate-plans/:id/packages", "setup", ({ db, user, params, body }) => setPlanPackage(db, user, Number(params.id), Number(body.package_id), body.mode ?? null));
r("GET", "/api/reservations/:id/packages", "stays.read", ({ db, params }) => reservationPackages(db, Number(params.id)));
r("POST", "/api/reservations/:id/packages", "stays", ({ db, user, params, body }) => addReservationPackage(db, user, Number(params.id), Number(body.package_id), body.mode ?? "extra"));
r("POST", "/api/reservations/:id/packages/remove", "stays", ({ db, user, params, body }) => removeReservationPackage(db, user, Number(params.id), Number(body.package_id)));
r("GET", "/api/groups", "stays.read", ({ db }) => listGroups(db));
r("POST", "/api/groups", "stays", ({ db, user, body }) => createGroup(db, user, body));
r("GET", "/api/groups/:id", "stays.read", ({ db, params }) => groupDetail(db, Number(params.id)));
r("PATCH", "/api/groups/:id", "stays", ({ db, user, params, body }) => updateGroup(db, user, Number(params.id), body));
r("PUT", "/api/groups/:id/block", "stays", ({ db, user, params, body }) => setBlock(db, user, Number(params.id), { room_type_id: Number(body.room_type_id), rooms: Number(body.rooms), rate: Number(body.rate) }));
r("POST", "/api/groups/:id/rooming-list", "stays", ({ db, user, params, body }) => importRoomingFile(db, user, Number(params.id), { csv: body.csv, xlsx_base64: body.xlsx_base64, dryRun: !!body.dry_run, update: !!body.update }));
r("PUT", "/api/groups/:id/deposits", "stays", ({ db, user, params, body }) => setDeposits(db, user, Number(params.id), body));
r("PUT", "/api/groups/:id/attrition", "stays", ({ db, user, params, body }) => setAttrition(db, user, Number(params.id), body));
r("POST", "/api/groups/:id/attrition/post", "folio.reverse", ({ db, user, params }) => postAttrition(db, user, Number(params.id)));
r("PUT", "/api/groups/:id/routes", "stays", ({ db, user, params, body }) => setRoutes(db, user, Number(params.id), body.routes));
r("GET", "/api/documents/group/:id", "stays.read", ({ db, user, params }) => ({ __html: groupContractHtml(db, Number(params.id), user) }));
r("POST", "/api/groups/:id/cancel", "stays", ({ db, user, params, body }) => cancelGroup(db, user, Number(params.id), body));
r("POST", "/api/auto-assign", "stays", ({ db, user, body }) => autoAssign(db, user, { from: body.from, to: body.to, dryRun: !!body.dry_run }));
r("POST", "/api/reservations/:id/assign-room", "stays", ({ db, user, params, body }) => assignRoom(db, user, Number(params.id), body.room_id ?? null));

r("GET", "/api/openapi.json", "any", () => ({
  openapi: "3.0.3", info: { title: "StayRetto API", version: "0.2.0", description: "Hotel management software by Raktim Ranjit. Session cookie auth. Every non-GET request needs header x-hotel-csrf: 1. Money is integer minor units." },
  paths: Object.fromEntries([...new Set(routes.map((x) => x.path))].sort().map((p) => [p.replace(/:(\w+)/g, "{$1}"), Object.fromEntries(routes.filter((x) => x.path === p).map((x) => [x.method.toLowerCase(), { summary: `${x.method} ${p}`, "x-permission": x.perm ?? "public", responses: { 200: { description: "OK" } } }]))])),
}));
void setSetting; void getReservation; void postPayment; void requireShiftIfEnabled;

onApproved("rates.bulk", (db, requester, approver, p) => bulkEdit(db, requester, p));
onApproved("folio.discount", (db, requester, approver, p) => ({ line_id: postDiscount(db, approver, p) }));
