// Browser smoke test: signs in through the real UI, visits every section, and fails on console errors, CSP violations or page errors.
// Needs Playwright (not a dependency of the project):  npm i -D playwright && npx playwright install chromium
//   node e2e/run.mjs            runs the checks
//   SHOTS=./docs/screenshots node e2e/run.mjs   also saves screenshots of each section (demo data only)
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, setSetting } from "../src/db.js";
import { createUser } from "../src/auth.js";
import { createApp } from "../src/server.js";
import { createHmac } from "node:crypto";

// a local stand-in for Stripe's API, so the payment-link and refund screens can be driven end to end (the real Stripe is not contacted)
const fakeStripe = createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/checkout/sessions") return res.end(JSON.stringify({ id: "cs_e2e_" + Date.now(), url: "https://checkout.stripe.test/c/pay/e2e" }));
    if (req.url === "/v1/refunds") return res.end(JSON.stringify({ id: "re_e2e_" + Date.now(), status: "succeeded" }));
    res.statusCode = 404; res.end("{}");
  });
}).listen(0);
Object.assign(process.env, { STRIPE_SECRET_KEY: "sk_test_e2e", STRIPE_WEBHOOK_SECRET: "whsec_e2e", STRIPE_API_BASE: `http://127.0.0.1:${fakeStripe.address().port}/v1`, ALLOW_PRIVATE_URLS: "1" });

let chromium;
try { ({ chromium } = await import("playwright")); } catch {
  try { const { createRequire } = await import("node:module"); ({ chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_DIR ?? "playwright")); }
  catch { console.log("playwright is not installed; skipping the browser test (set PLAYWRIGHT_DIR to its folder if it is installed globally)"); process.exit(0); }
}

const db = openDb(join(mkdtempSync(join(tmpdir(), "e2e-")), "hotel.db"));
createUser(db, { username: "owner", name: "Owner", role: "owner", password: "demo-owner-pass" });
setSetting(db, "hotel_name", "Demo Residency"); setSetting(db, "online_booking_enabled", "1");
const server = createServer(createApp(db)).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

// seed through the public API so the test also exercises it
let cookie = "";
const call = async (path, method = "GET", body) => {
  const res = await fetch(base + path, { method, headers: { cookie, "x-hotel-csrf": "1", "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const sc = res.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  const j = await res.json(); if (!res.ok) throw new Error(`${path} ${JSON.stringify(j)}`); return j;
};
await call("/api/login", "POST", { username: "owner", password: "demo-owner-pass" });
const d0 = (await call("/api/me")).business_date, add = (n) => new Date(Date.parse(d0) + n * 864e5).toISOString().slice(0, 10);
const std = (await call("/api/room-types", "POST", { name: "Standard", base_rate: 8000 })).id, dlx = (await call("/api/room-types", "POST", { name: "Deluxe", base_rate: 12000, max_adults: 3 })).id;
for (const n of ["101", "102", "103", "104"]) await call("/api/rooms", "POST", { number: n, room_type_id: std, floor: "1" });
for (const n of ["201", "202"]) await call("/api/rooms", "POST", { number: n, room_type_id: dlx, floor: "2" });
await call("/api/tax-rules", "POST", { dept: "room", name: "Room tax (demo)", rate_bp: 1000, code: "996311", components: [{ name: "State tax", share_bp: 5000 }, { name: "Local tax", share_bp: 5000 }] });
await call("/api/tax-rules", "POST", { dept: "restaurant", name: "Food tax (demo)", rate_bp: 500 });
await call("/api/rate-plans", "POST", { code: "NR", name: "Non-refundable", adjust_type: "percent_bp", adjust_value: -1000 });
await call("/api/rate-rules", "POST", { room_type_id: std, start_date: add(2), end_date: add(30), amount: 9000, dow_mask: 0b0110000, priority: 1, label: "Weekend" });
await call("/api/restrictions", "POST", { room_type_id: dlx, start_date: add(10), end_date: add(12), min_los: 2 });
for (const [c, n, p, st] of [["Mains", "Paneer butter masala", 950, "kitchen"], ["Mains", "Grilled chicken", 1250, "kitchen"], ["Drinks", "Fresh lime soda", 300, "bar"]]) { const m = await call("/api/menu", "POST", { category: c, name: n, price: p }); await call(`/api/menu/${m.id}`, "PATCH", { station: st }); }
for (const n of ["T1", "T2", "T3"]) await call("/api/tables", "POST", { name: n, seats: 4 });
await call("/api/employees", "POST", { name: "Asha Verma", department: "Front desk", job_title: "Receptionist", pay_type: "monthly", base_amount: 120000 });
await call("/api/employees", "POST", { name: "Ravi Das", department: "Housekeeping", job_title: "Room attendant", pay_type: "hourly", base_amount: 800 });
await call("/api/settings", "PUT", { hotel_address: "12 Lake Road\nMysuru", hotel_tax_id: "DEMO-TAX-0001", tax_id_label: "Tax ID", home_state: "Karnataka" });
const mk = (t, n, ci, co, x = {}) => call("/api/reservations", "POST", { room_type_id: t, guest_name: n, check_in: ci, check_out: co, ...x });
const a = await mk(std, "Priya Sharma", d0, add(3), { phone: "+91 98765 43210", email: "priya@example.test", state: "Karnataka" });
await mk(std, "Daniel Okafor", d0, add(2), { nationality: "Nigeria" }); const c = await mk(dlx, "Mei Tanaka", d0, add(4), { nationality: "Japan", state: "Kerala" });
await mk(std, "Lucas Meyer", add(1), add(3)); await mk(dlx, "Sara Ali", add(2), add(5));
const rooms = await call("/api/rooms"); const rid = (n) => rooms.find((r) => r.number === n).id;
// lay the ground floor out like a real corridor hotel: rooms on both sides, stairs and a lift at the end
for (const [n, x, y] of [["103", 0, 2], ["104", 1, 2]]) await call(`/api/floor-plan/rooms/${rid(n)}`, "PATCH", { x, y });
{ const plan = await call("/api/floor-plan"); const g = plan.floors.find((f) => f.name === "1"); await call(`/api/floors/${g.id}`, "PATCH", { name: "Ground floor" });
  await call("/api/floor-plan/elements", "POST", { floor_id: g.id, kind: "corridor", label: "Corridor", x: 0, y: 1, w: 8, h: 1 });
  await call("/api/floor-plan/elements", "POST", { floor_id: g.id, kind: "stairs", x: 8, y: 0, w: 1, h: 3 });
  await call("/api/floor-plan/elements", "POST", { floor_id: g.id, kind: "lift", x: 9, y: 0, w: 1, h: 3 });
  await call("/api/floor-plan/elements", "POST", { floor_id: g.id, kind: "restaurant", label: "Restaurant", x: 3, y: 2, w: 3, h: 1 });
  await call("/api/floors/" + plan.floors.find((f) => f.name === "2").id, "PATCH", { name: "First floor" }); }
await call(`/api/reservations/${a.id}/check-in`, "POST", { room_id: rid("101") }); await call(`/api/reservations/${c.id}/check-in`, "POST", { room_id: rid("201") });
await call("/api/night-audit", "POST"); // posts two room nights and moves the business date forward
await call(`/api/folios/${a.folio_id}/charges`, "POST", { dept: "laundry", description: "Laundry", unit_amount: 450 });
const o = await call("/api/orders", "POST", { table_id: 1 }); await call(`/api/orders/${o.id}/items`, "POST", { menu_item_id: 2, qty: 2 }); await call(`/api/orders/${o.id}/items`, "POST", { menu_item_id: 3, qty: 2 }); await call(`/api/orders/${o.id}/kitchen`, "POST");
const o2 = await call("/api/orders", "POST", { table_id: 2 }); await call(`/api/orders/${o2.id}/items`, "POST", { menu_item_id: 1 }); await call(`/api/orders/${o2.id}/bill`, "POST", { type: "room", room_number: "101", guest_name: "Priya" });
await call(`/api/rooms/${rid("104")}/out-of-order`, "POST", { from: add(1), reason: "Bathroom repair" }); await call(`/api/rooms/${rid("103")}/housekeeping`, "POST", { status: "dirty" });
await call("/api/hk/generate", "POST", {});
await call("/api/accounts", "POST", { name: "Northwind Travel", type: "agent", credit_limit: 500000, terms_days: 15, commission_bp: 1000 });
await call("/api/work-orders", "POST", { room_id: rid("102"), title: "Air conditioner is noisy", priority: "high" });
await call("/api/employees/2/clock-in", "POST", {});

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: SHOTS_SCALE() });
function SHOTS_SCALE() { return process.env.SHOTS ? 2 : 1; }
const problems = [];
const patches = [];
page.on("console", (m) => { if (m.type() === "error" && !/401 \(Unauthorized\)|409 \(Conflict\)|400 \(Bad Request\)/.test(m.text())) problems.push("console: " + m.text().slice(0, 200)); });
page.on("pageerror", (e) => problems.push("pageerror: " + String(e).slice(0, 200)));
page.on("response", async (r) => { if (r.request().method() === "PATCH" && r.url().includes("/floor-plan/")) patches.push(`${r.status()} ${r.request().postData()} ${(await r.text().catch(() => "")).slice(0, 120)}`); });
page.on("response", (r) => { if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`); });
await page.goto(base + "/");
await page.fill("input[name=username]", "owner"); await page.fill("input[name=password]", "demo-owner-pass"); await page.click("button[type=submit]");
await page.waitForSelector("nav.tabs");
const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, name + ".png"), fullPage: false }); };
const tabs = await page.$$eval("nav.tabs button", (bs) => bs.map((b) => b.textContent));
const names = { "Front desk": "01-front-desk", Guests: "08-guests", Rooms: "02-rooms-housekeeping", Restaurant: "03-restaurant", Accounts: "09-accounts", "Staff & payroll": "04-staff-payroll", Reports: "05-reports", "Channels & messages": "10-channels", Setup: "06-setup" };
let visited = 0;
for (const t of tabs) {
  await page.click(`nav.tabs button:text-is("${t}")`); await page.waitForTimeout(400);
  if (t === "Restaurant") { await page.click('button:has-text("Open order")').catch(() => {}); await page.waitForTimeout(400); }
  await shot(names[t] ?? t); visited++;
  const subs = await page.$$eval("nav.subtabs button", (bs) => bs.map((b) => b.textContent));
  for (const s of subs.slice(1)) { await page.click(`nav.subtabs button:text-is("${s}")`); await page.waitForTimeout(300); visited++; if (process.env.SHOTS && ["Cleaning tasks", "Floor plan", "Floor map"].includes(s)) await shot(`${names[t]}-${s.toLowerCase().replace(/\W+/g, "-")}`); }
}
await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForTimeout(300);
await page.locator('tr:has-text("Priya Sharma") button:has-text("Folio")').click(); await page.waitForTimeout(500); await shot("07-folio");
if (process.env.SHOTS) { await page.goto(base + "/book.html"); await page.waitForTimeout(300); await page.click('button:has-text("Check availability")'); await page.waitForTimeout(400); await shot("11-public-booking"); }
// floor-plan editor: real clicks, a real drag and a keyboard move
{
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs");
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Floor plan")'); await page.waitForSelector(".fp-grid");
  const planOf = () => page.evaluate(() => fetch("/api/floor-plan").then((r) => r.json()));
  const find = async (num) => { for (const f of (await planOf()).floors) for (const r of f.rooms) if (r.number === num) return { ...r, floor: f }; return null; };
  await page.locator(".fp-cell").first().click();
  await page.fill("input[name=number]", "E2E-1"); await page.click('button:text-is("Add room")');
  await page.waitForSelector('.fp-room[aria-label^="E2E-1"]', { timeout: 5000 }).catch(async () => { throw new Error("floor plan: new room did not appear. Toast: " + (await page.locator(".toast").allTextContents()).join(" | ")); });
  const before = await find("E2E-1");
  if (!before) problems.push("floor plan: room was not created from the grid");
  await page.locator('.fp-room[aria-label^="E2E-1"]').dragTo(page.locator(".fp-cell").nth(3)); await page.waitForTimeout(600);
  const dropped = await find("E2E-1");
  if (!dropped || (dropped.x === before.x && dropped.y === before.y)) problems.push("floor plan: dragging a room to an empty square did not move it " + JSON.stringify(patches.slice(-3)) + JSON.stringify({ before: before && [before.x, before.y, before.floor.name], dropped: dropped && [dropped.x, dropped.y, dropped.floor.name] }));
  await page.locator('.fp-room[aria-label^="E2E-1"]').click(); await page.waitForTimeout(300);
  await page.locator('.fp-room[aria-label^="E2E-1"]').press("ArrowLeft"); await page.waitForTimeout(600);
  const nudged = await find("E2E-1");
  if (!nudged || nudged.x !== dropped.x - 1) problems.push("floor plan: the arrow key did not move the selected room " + JSON.stringify({ dropped: dropped && [dropped.x, dropped.y], nudged: nudged && [nudged.x, nudged.y] }));
  // an impossible drop is refused with a message and nothing moves
  const occupiedAt = (await planOf()).floors[0].rooms[0];
  await page.locator('.fp-room[aria-label^="E2E-1"]').click();
  await page.fill('input[name=x]', String(occupiedAt.x + 1)); await page.fill('input[name=y]', String(occupiedAt.y + 1)); await page.click('button:text-is("Save room")'); await page.waitForTimeout(500);
  const stillThere = await find("E2E-1");
  if (stillThere && stillThere.floor.id === (await planOf()).floors[0].id && stillThere.x === occupiedAt.x && stillThere.y === occupiedAt.y) problems.push("floor plan: an overlapping move was accepted");
  await page.click('nav.tabs button:text-is("Rooms")'); await page.click('nav.subtabs button:text-is("Floor map")'); await page.waitForSelector(".fp-room.state-occupied, .fp-room.state-vacant");
  visited++;
}

// 0.3 interface: dashboard, quick search, calendar drag and click, dialogs, sorting, phone layout
{
  const apiGet = (path) => page.evaluate((u) => fetch(u).then((r) => r.json()), path);
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs");
  await page.click('nav.tabs button:text-is("Dashboard")'); await page.waitForSelector(".tile");
  if ((await page.locator(".tile").count()) < 5) problems.push("dashboard: fewer than 5 summary tiles");
  const before = (await apiGet("/api/dashboard")).arrivals.length;
  const checkIn = page.locator("#arrivals .wrow button:has-text('Check in'):not([disabled])").first();
  if (await checkIn.count()) { await checkIn.click(); await page.waitForTimeout(600); const after = (await apiGet("/api/dashboard")).arrivals.length; if (after !== before - 1) problems.push(`dashboard: check-in from the list did not remove the arrival (${before} -> ${after})`); }
  await page.keyboard.press("/"); await page.waitForSelector("dialog.palette[open]");
  await page.fill(".pal-input", "Priya"); await page.waitForSelector(".pal-list li[role=option]", { timeout: 4000 }).catch(() => problems.push("search: no result for a known guest"));
  await page.keyboard.press("Enter"); await page.waitForSelector("h2:has-text('Folio')", { timeout: 4000 }).catch(() => problems.push("search: Enter did not open the booking"));
  await page.click('nav.tabs button:text-is("Calendar")'); await page.waitForSelector(".tape .tbar");
  const un = page.locator(".trow.unassigned .tbar").first();
  if (await un.count()) {
    const name = (await un.locator(".tname").textContent()).trim();
    const tapeBefore = await apiGet(`/api/tape?from=${d0}&days=14`);
    const target = tapeBefore.unassigned[0].room_type_id; const room = tapeBefore.rooms.find((r) => r.room_type_id === target && r.stays.length === 0);
    if (room) {
      await un.dragTo(page.locator(`.trow.room[data-room="${room.number}"]`)); await page.waitForTimeout(700);
      const held = (await apiGet(`/api/tape?from=${d0}&days=14`)).rooms.find((r) => r.id === room.id).stays.length;
      if (held !== 1) problems.push(`calendar: dragging "${name}" onto room ${room.number} did not hold the room`);
    }
  } else problems.push("calendar: expected an unassigned booking in the demo data");
  const cells = page.locator(".trow.room .tcells").first(); const box = await cells.boundingBox();
  await page.mouse.click(box.x + box.width - 30, box.y + 8); await page.waitForSelector("dialog.modal[open]");
  await page.fill("dialog.modal input[name=guest_name]", "Calendar Click Guest"); await page.click("dialog.modal button[type=submit]"); await page.waitForTimeout(700);
  if (!(await apiGet("/api/reservations?q=Calendar%20Click")).length) problems.push("calendar: clicking an empty day and saving did not create a booking");
  await page.keyboard.press("Escape");
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.locator("th.sortable", { hasText: "Guest" }).click();
  if ((await page.locator("th[aria-sort]").count()) !== 1) problems.push("tables: clicking a heading did not sort");
  await page.click("button:has-text('Cancel')").catch(() => {}); // opens a dialog instead of a browser prompt
  if (!(await page.locator("dialog.modal[open]").count())) problems.push("desk: Cancel did not open an in-page dialog");
  await page.keyboard.press("Escape");
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  phone.on("pageerror", (e) => problems.push("phone pageerror: " + e));
  await phone.goto(base + "/"); await phone.fill("input[name=username]", "owner"); await phone.fill("input[name=password]", "demo-owner-pass"); await phone.click("button[type=submit]"); await phone.waitForSelector(".tile");
  if (await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) problems.push("dashboard overflows horizontally on a phone");
  if (process.env.SHOTS) { await phone.screenshot({ path: join(process.env.SHOTS, "phone-dashboard.png") }); await page.click('nav.tabs button:text-is("Calendar")'); await page.waitForTimeout(400); await shot("Calendar"); }
  visited += 3;
}
// Phase 1 exit criterion: a desk user books in < 30 s, checks in in < 60 s, checks out in < 45 s. A script is faster than a person, so each flow
// also counts the user actions (key presses, field entries, clicks); the budget below is what a trained person can do within those limits.
{
  const T = {}; const run = async (name, budgetActions, fn) => { const t0 = Date.now(); const actions = await fn(); T[name] = { ms: Date.now() - t0, actions };
    if (actions > budgetActions) problems.push(`timing: ${name} took ${actions} actions (budget ${budgetActions})`); };
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Dashboard")'); await page.waitForSelector(".tile");
  const guestName = "Timing Walkin " + Date.now().toString().slice(-5);
  await run("book", 4, async () => {
    await page.keyboard.press("n"); await page.waitForSelector("dialog.modal[open] input[name=guest_name]");
    await page.fill("dialog.modal[open] input[name=guest_name]", guestName); await page.click("dialog.modal[open] button[type=submit]");
    await page.waitForSelector(".toast:has-text('Booked')", { timeout: 5000 }); return 3; });
  await run("check-in", 3, async () => {
    const row = page.locator("#arrivals .wrow", { hasText: guestName }); await row.waitFor({ timeout: 5000 }); await row.locator("button:has-text('Check in'):not([disabled])").click();
    await page.waitForSelector(`.toast:has-text('${guestName}')`, { timeout: 5000 }); return 1; });
  await run("check-out", 6, async () => {
    await page.keyboard.press("/"); await page.waitForSelector("dialog.palette[open]"); await page.fill(".pal-input", guestName);
    await page.waitForSelector(".pal-list li[role=option]", { timeout: 4000 }); await page.keyboard.press("Enter");
    await page.waitForSelector("button:has-text('Check out guest')", { timeout: 4000 }); await page.click("button:has-text('Check out guest')");
    // this walk-in leaves a day early, so the checklist shows the early-departure note; one more key press confirms it
    await page.waitForSelector("dialog.modal[open] .checklist", { timeout: 4000 }); await page.keyboard.press("Enter");
    await page.waitForSelector(".toast:has-text('Checked out')", { timeout: 5000 }); return 6; });
  console.log("timing (scripted):", Object.entries(T).map(([k, v]) => `${k} ${v.ms} ms / ${v.actions} actions`).join(" · "));
  await page.keyboard.press("Escape"); visited += 1;
}
// check-in wizard and check-out checklist (#71): ID required -> wizard opens, keyboard-only through the steps; balance -> checklist takes payment
{
  await call("/api/settings", "PUT", { require_id_at_checkin: true });
  const wiz = await mk(dlx, "Wizard Guest", (await call("/api/me")).business_date, add(2));
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Dashboard")'); await page.waitForSelector(".tile");
  const row = page.locator("#arrivals .wrow", { hasText: "Wizard Guest" }); await row.waitFor({ timeout: 5000 });
  await row.locator("button:has-text('Check in'):not([disabled])").click();
  await page.waitForSelector("dialog.modal[open] ol.steps", { timeout: 4000 }).catch(() => problems.push("wizard: did not open although ID is required"));
  await page.keyboard.press("Enter"); // empty ID: must stay on step 1 with a message
  if (!(await page.locator("dialog.modal[open] .err:has-text('ID number')").count())) problems.push("wizard: moved on without the required ID");
  await page.fill("dialog.modal[open] input[name=id_number]", "WZ-12345"); await page.keyboard.press("Enter");
  await page.waitForSelector("dialog.modal[open] .roomlist", { timeout: 3000 }).catch(() => problems.push("wizard: no room step after ID"));
  if (process.env.SHOTS) await shot("Wizard-room");
  await page.keyboard.press("Enter"); // room is pre-selected
  await page.waitForSelector("dialog.modal[open] .summary", { timeout: 3000 }).catch(() => problems.push("wizard: no confirm step"));
  if (process.env.SHOTS) await shot("Wizard-confirm");
  await page.keyboard.press("Enter"); await page.waitForSelector(".toast:has-text('Wizard Guest')", { timeout: 5000 }).catch(() => problems.push("wizard: check-in did not complete from the keyboard"));
  const after = await call(`/api/reservations/${wiz.id}`);
  if (after.status !== "checked_in") problems.push("wizard: reservation not checked in");
  const gp = await call(`/api/guests/${after.guest_id}`); if (!/2345$/.test(gp.guest.id_number)) problems.push("wizard: ID was not saved on the guest (shown masked: " + gp.guest.id_number + ")");
  await call("/api/settings", "PUT", { require_id_at_checkin: false });
  // check-out with a balance: the checklist takes the payment
  await call(`/api/folios/${after.folio_id ?? after.folios[0].id}/charges`, "POST", { dept: "minibar", description: "Minibar", unit_amount: 700 });
  await page.keyboard.press("/"); await page.waitForSelector("dialog.palette[open]"); await page.fill(".pal-input", "Wizard Guest");
  await page.waitForSelector(".pal-list li[role=option]", { timeout: 4000 }); await page.keyboard.press("Enter");
  await page.click("button:has-text('Check out guest')");
  await page.waitForSelector("dialog.modal[open] .checklist", { timeout: 4000 }).catch(() => problems.push("checkout: checklist did not open for a guest who owes money"));
  if (!(await page.locator("dialog.modal[open] .checklist:has-text('unpaid balance')").count())) problems.push("checkout: balance not listed");
  if (process.env.SHOTS) await shot("Checkout-checklist");
  await page.click("dialog.modal[open] button[type=submit]"); await page.waitForSelector(".toast:has-text('Checked out')", { timeout: 5000 }).catch(() => problems.push("checkout: pay-and-check-out did not complete"));
  if ((await call(`/api/reservations/${wiz.id}`)).status !== "checked_out") problems.push("checkout: not checked out after paying");
  await page.keyboard.press("Escape"); visited += 2;
}
// room features, auto-assign with preferences, and drag-to-extend on the calendar (#17)
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rooms & rates")');
  const featRow = page.locator('tr:has(input[aria-label="Features of room 202"])');
  await featRow.waitFor({ timeout: 4000 }).catch(() => problems.push("setup: room features card missing"));
  await featRow.locator("input").fill("Sea View, king"); await featRow.locator("button:has-text('Save')").click(); await page.waitForTimeout(500);
  if (!(await call("/api/rooms")).find((r) => r.number === "202")?.features?.includes("sea_view")) problems.push("setup: room features were not saved");
  const sel = page.locator("select[aria-label='First room']"); await sel.selectOption({ label: "201 · Deluxe" }); await page.locator("select[aria-label='Second room']").selectOption({ label: "202 · Deluxe" });
  await page.click("button:text-is('Connect')"); await page.waitForSelector("td:text-is('Remove'), button:has-text('Remove')", { timeout: 4000 }).catch(() => problems.push("setup: connecting rooms did not appear"));
  const pref = await call("/api/reservations", "POST", { room_type_id: dlx, guest_name: "Pref Guest", check_in: add(6), check_out: add(7), prefs: "sea_view" });
  await page.click('nav.tabs button:text-is("Calendar")'); await page.waitForSelector(".tape .tbar");
  await page.click('button:has-text("Auto-assign rooms")');
  await page.waitForSelector("dialog.modal[open]:has-text('Pref Guest')", { timeout: 4000 }).catch(() => problems.push("calendar: auto-assign preview did not list the guest"));
  if (process.env.SHOTS) await shot("Auto-assign");
  await page.click("dialog.modal[open] button[type=submit]"); await page.waitForTimeout(800);
  const got = await call(`/api/reservations/${pref.id}`);
  if (got.room_number !== "202") problems.push(`calendar: auto-assign gave ${got.room_number ?? "no room"} instead of the sea_view room 202`);
  // drag the right edge of that booking one day to the right
  await page.waitForFunction(() => !document.querySelector(".toast"), null, { timeout: 12000 }); // toasts sit above the grid for a few seconds
  const bar = page.locator(`.tbar[aria-label*="Pref Guest"]`).first(); await bar.waitFor({ timeout: 4000 });
  const hb = await bar.locator(".thandle").boundingBox(); const cellW = (await page.locator(".trow.room .tcells").first().boundingBox()).width / 14;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2); await page.mouse.down(); await page.mouse.move(hb.x + hb.width / 2 + cellW * 1.05, hb.y + hb.height / 2, { steps: 6 }); await page.mouse.up(); await page.waitForTimeout(900);
  const ext = await call(`/api/reservations/${pref.id}`);
  if (ext.check_out !== add(8)) problems.push(`calendar: dragging the bar edge did not extend the stay (check-out ${ext.check_out}, expected ${add(8)})`);
  if (process.env.SHOTS) await shot("Calendar-extend");
  visited += 2;
}
// groups (#18): create a block, import a rooming list through the UI (one bad row refused, then a good list), pickup shows
{
  await page.click('nav.tabs button:text-is("Groups")'); await page.waitForSelector("text=Groups");
  await page.click('button:has-text("New group")'); await page.waitForSelector("dialog.modal[open] input[name=name]");
  const gm = await call("/api/me"); const ga = (n) => new Date(Date.parse(gm.business_date) + n * 864e5).toISOString().slice(0, 10);
  await page.fill("dialog.modal[open] input[name=name]", "E2E Wedding"); await page.fill("dialog.modal[open] input[name=arrival]", ga(20)); await page.fill("dialog.modal[open] input[name=departure]", ga(22));
  await page.fill("dialog.modal[open] input[name=cutoff_date]", ga(10)); await page.fill("dialog.modal[open] input[name=rooms]", "2"); await page.fill("dialog.modal[open] input[name=rate]", "70");
  await page.click("dialog.modal[open] button[type=submit]"); await page.waitForSelector("h2:has-text('E2E Wedding')", { timeout: 5000 }).catch(() => problems.push("groups: group was not created"));
  await page.fill("textarea[aria-label='Rooming list']", "guest_name,room_type\nOne Guest,Standard\n,Standard\n");
  await page.click('button:has-text("Import guests")'); await page.waitForSelector(".err:has-text('Row 3')", { timeout: 4000 }).catch(() => problems.push("groups: bad row was not reported with its row number"));
  if (process.env.SHOTS) await shot("Group-error");
  await page.fill("textarea[aria-label='Rooming list']", "guest_name,room_type,email\nOne Guest,Standard,one@example.test\nTwo Guest,Standard,\n");
  await page.click('button:has-text("Import guests")'); await page.waitForSelector("td:text-is('Two Guest')", { timeout: 5000 }).catch(() => problems.push("groups: imported guests not listed"));
  if (!(await page.locator("td:text-is('2')").count())) problems.push("groups: pickup count missing");
  if (process.env.SHOTS) await shot("Group-detail");
  // groups part 2: quote flow, deposit schedule, attrition, routing, master bill screen, Excel list, re-import, quote document
  {
    await page.click('button:text-is("Mark quoted")'); await page.waitForSelector('button:text-is("Mark definite")', { timeout: 4000 }).catch(() => problems.push("groups: Mark quoted did not move the group to quoted"));
    await page.click('button:text-is("Mark definite")'); await page.waitForSelector("h2 .pill:text-is('definite')", { timeout: 4000 }).catch(() => problems.push("groups: Mark definite did not work"));
    await page.click('button:text-is("Set a schedule")'); await page.fill("dialog.modal[open] textarea[name=lines]", `${ga(5)}, 50.00, Booking deposit\n${ga(9)}, 100.00, Balance`); await page.check("dialog.modal[open] input[name=auto]");
    await page.click("dialog.modal[open] button[type=submit]"); await page.waitForSelector("td:text-is('Booking deposit')", { timeout: 4000 }).catch(() => problems.push("groups: deposit schedule not shown"));
    await page.click('button:text-is("Add a clause")'); await page.fill("dialog.modal[open] input[name=allowed]", "20"); await page.click("dialog.modal[open] button[type=submit]");
    await page.waitForSelector("text=Allowed shortfall 20%", { timeout: 4000 }).catch(() => problems.push("groups: attrition clause not shown"));
    await page.locator("input[name=route_restaurant]").check(); await page.click('button:text-is("Save routing")'); await page.waitForTimeout(500);
    const gid = (await call("/api/groups")).find((x) => x.name === "E2E Wedding").id;
    const gd = await call(`/api/groups/${gid}`);
    if (!gd.routes.find((x) => x.dept === "restaurant")?.to_master) problems.push("groups: routing rule was not saved");
    if (gd.deposits.instalments.length !== 2 || !gd.deposits.auto_release_unpaid) problems.push("groups: deposit schedule not saved " + JSON.stringify(gd.deposits));
    const doc = await fetch(`${base}/api/documents/group/${gid}`, { headers: { cookie: await page.evaluate(() => document.cookie) } }); 
    if (doc.status !== 200 && doc.status !== 401) problems.push("groups: quote document did not answer " + doc.status);
    const docHtml = await page.evaluate((u) => fetch(u).then((r) => r.text()), `/api/documents/group/${gid}`);
    if (!/Group contract/.test(docHtml) || !/Booking deposit/.test(docHtml) || !/up to 20% fewer/.test(docHtml)) problems.push("groups: contract document is missing its parts");
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "group-part2.png"), fullPage: true });
    // Excel list through the file chooser, then a re-import that edits a matched guest
    await call(`/api/groups/${gid}/block`, "PUT", { room_type_id: std, rooms: 4, rate: 7000 });
    const { makeXlsx } = await import("../test-support/makexlsx.js");
    await page.setInputFiles("input[type=file]", { name: "list.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: makeXlsx([["guest_name", "room_type", "adults"], ["Excel Guest", "Standard", 1]]) });
    await page.click('button:has-text("Check the list")'); await page.waitForSelector("text=1 to add", { timeout: 4000 }).catch(async () => problems.push("groups: Excel list was not read: " + (await page.locator("[role=status]").allTextContents()).join("|")));
    await page.click('button:has-text("Import guests")'); await page.waitForTimeout(600);
    await page.setInputFiles("input[type=file]", { name: "list2.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: makeXlsx([["guest_name", "adults", "notes"], ["Excel Guest", 2, "needs a cot"]]) });
    await page.check("#reimport"); await page.click('button:has-text("Check the list")'); await page.waitForSelector("text=1 to change", { timeout: 4000 }).catch(() => problems.push("groups: re-import did not match the guest"));
    await page.click('button:has-text("Import guests")'); await page.waitForTimeout(600);
    const mem = (await call(`/api/groups/${gid}`)).members.filter((x) => x.guest === "Excel Guest");
    if (mem.length !== 1) problems.push("groups: re-import created a duplicate guest");
    await page.setInputFiles("input[type=file]", { name: "bad.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("not a workbook") });
    await page.click('button:has-text("Check the list")'); await page.waitForSelector(".err:has-text('not an Excel')", { timeout: 4000 }).catch(() => problems.push("groups: a bad Excel file was not refused with a message"));
    await page.click('button:text-is("Open the full master bill")'); await page.waitForSelector("h2:has-text('master bill')", { timeout: 4000 }).catch(() => problems.push("groups: master bill screen did not open"));
    if (process.env.SHOTS) await shot("Group-master-bill");
    await page.click('button:text-is("← Back")'); await page.waitForSelector("h2:has-text('E2E Wedding')", { timeout: 4000 }).catch(() => problems.push("groups: Back from the master bill lost the group"));
  }
  await page.click('button:has-text("All groups")'); await page.waitForSelector("td:has-text('picked up')", { timeout: 4000 }).catch(() => problems.push("groups: list does not show pickup"));
  visited += 1;
}
// packages (#19): create in Setup, include in a rate plan, add as an extra on a booking's folio screen
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rooms & rates")');
  const pf = page.locator("form", { has: page.locator("input[name=code][placeholder=BKFST]") });
  await pf.locator("input[name=code]").fill("BKFST"); await pf.locator("input[name=name]").fill("Breakfast"); await pf.locator("input[name=price]").fill("8"); await pf.locator("select[name=per]").selectOption("person_night");
  await pf.locator("button[type=submit]").click(); await page.waitForSelector("td:text-is('BKFST')", { timeout: 4000 }).catch(() => problems.push("packages: new package not listed"));
  await page.locator("select[aria-label='Rate plan']").selectOption({ index: 0 }); await page.locator("select[aria-label='Package']").first().selectOption({ label: "Breakfast" });
  await page.click("button:text-is('Add to plan')"); await page.waitForSelector("td:text-is('included')", { timeout: 4000 }).catch(() => problems.push("packages: plan inclusion not listed"));
  const pr = await call("/api/reservations", "POST", { room_type_id: std, guest_name: "Package Guest", check_in: add(40), check_out: add(41) });
  const pk0 = await call(`/api/reservations/${pr.id}/packages`);
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.locator('tr:has-text("Package Guest") button:has-text("Folio")').click(); await page.waitForSelector("text=Packages (meals, parking, transfers)", { timeout: 4000 }).catch(() => problems.push("packages: card missing on the folio screen"));
  await page.locator("select[aria-label='How it is charged']").selectOption("extra"); await page.click("button:text-is('Add package')");
  await page.waitForSelector("td:text-is('extra')", { timeout: 4000 }).catch(() => problems.push("packages: added package not listed on the booking"));
  if ((await call(`/api/reservations/${pr.id}/packages`)).length !== pk0.length + 1) problems.push("packages: booking did not get the package");
  if (process.env.SHOTS) await shot("Packages-folio");
  visited += 1;
}
// upsells (#22): a fee tier set in Setup makes an early arrival open the wizard with a charge/waive choice; an upgrade from the desk list
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rooms & rates")');
  const tf = page.locator("form", { has: page.locator("input[name=time][placeholder='12:00']") });
  await tf.waitFor({ timeout: 4000 }).catch(() => problems.push("setup: fee tier form missing"));
  await call("/api/settings", "PUT", { checkin_time: "23:59", checkout_time: "00:00" }); // every arrival today is "early", whatever time the test runs
  await tf.locator("select[name=kind]").selectOption("early_checkin"); await tf.locator("input[name=time]").fill("23:59"); await tf.locator("select[name=fee_kind]").selectOption("percent"); await tf.locator("input[name=value]").fill("50");
  await tf.locator("button[type=submit]").click(); await page.waitForSelector("td:has-text('Arriving before')", { timeout: 4000 }).catch(() => problems.push("setup: fee tier not listed"));
  const spare = (await call("/api/rooms")).find((r) => r.number === "E2E-1"); await call(`/api/rooms/${spare.id}/housekeeping`, "POST", { status: "clean" });
  const up = await call("/api/reservations", "POST", { room_type_id: std, guest_name: "Early Bird", check_in: (await call("/api/me")).business_date, check_out: add(4) });
  await page.click('nav.tabs button:text-is("Dashboard")'); await page.waitForSelector(".tile");
  const er = page.locator("#arrivals .wrow", { hasText: "Early Bird" }); await er.waitFor({ timeout: 5000 });
  const enabled = await er.locator("button:has-text('Check in'):not([disabled])").count();
  if (enabled) {
    await er.locator("button:has-text('Check in')").click();
    await page.waitForSelector("dialog.modal[open] ol.steps", { timeout: 4000 }).catch(() => problems.push("upsell: early arrival did not open the wizard"));
    await page.keyboard.press("Enter"); await page.waitForSelector("dialog.modal[open] .roomlist"); await page.keyboard.press("Enter"); // ID step (optional here), then the pre-selected room
    await page.waitForSelector("dialog.modal[open]:has-text('A fee of')", { timeout: 3000 }).catch(() => problems.push("upsell: no early-arrival fee step"));
    if (process.env.SHOTS) await shot("Early-fee");
    await page.locator("dialog.modal[open] input[value=waive]").check(); await page.click("dialog.modal[open] button[type=submit]");
    if (!(await page.locator("dialog.modal[open] .err:has-text('why')").count())) problems.push("upsell: waiving without a reason was allowed");
    await page.fill("dialog.modal[open] input[name=fee_reason]", "e2e loyalty"); await page.keyboard.press("Enter");
    await page.waitForSelector("dialog.modal[open] .summary", { timeout: 3000 }); await page.keyboard.press("Enter");
    await page.waitForSelector(".toast:has-text('Early Bird')", { timeout: 5000 }).catch(() => problems.push("upsell: check-in with a waived fee did not complete"));
    if ((await call(`/api/reservations/${up.id}`)).status !== "checked_in") problems.push("upsell: guest not checked in");
  } else problems.push("upsell: no clean standard room for the early arrival (test data)");
  await call("/api/settings", "PUT", { checkin_time: "14:00", checkout_time: "12:00" });
  // upgrade from the front desk list
  const ug = await call("/api/reservations", "POST", { room_type_id: std, guest_name: "Upgrade Guest", check_in: add(50), check_out: add(51) });
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.locator('tr:has-text("Upgrade Guest") button:has-text("Upgrade")').click();
  await page.waitForSelector("dialog.modal[open] select[name=room_type_id]", { timeout: 4000 }).catch(() => problems.push("upsell: upgrade dialog did not open"));
  if (process.env.SHOTS) await shot("Upgrade");
  await page.click("dialog.modal[open] button[type=submit]"); await page.waitForSelector(".toast:has-text('upgraded to')", { timeout: 4000 }).catch(() => problems.push("upsell: upgrade did not complete"));
  if ((await call(`/api/reservations/${ug.id}`)).room_type !== "Deluxe") problems.push("upsell: booking is not Deluxe after the upgrade");
  visited += 2;
}
// pricing (#26): extra-guest rates and a length-of-stay tier in Setup, then a bulk edit from the rate grid
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rooms & rates")');
  const ef = page.locator("form", { has: page.locator("input[name=extra_adult_rate]") });
  await ef.waitFor({ timeout: 4000 }).catch(() => problems.push("setup: extra guests card missing"));
  await ef.locator("select").selectOption({ label: "Standard" }); await ef.locator("input[name=included_adults]").fill("2"); await ef.locator("input[name=extra_adult_rate]").fill("20");
  await ef.locator("button[type=submit]").click(); await page.waitForTimeout(500);
  if ((await call("/api/room-types")).find((t) => t.name === "Standard")?.extra_adult_rate !== 2000) problems.push("setup: extra adult rate not saved");
  const lf = page.locator("form", { has: page.locator("input[name=min_nights]") });
  await lf.locator("input[name=min_nights]").fill("4"); await lf.locator("input[name=pct]").fill("10"); await lf.locator("button[type=submit]").click();
  await page.waitForSelector("td:text-is('10%')", { timeout: 4000 }).catch(() => problems.push("setup: length-of-stay tier not listed"));
  await page.click('nav.subtabs button:text-is("Rate grid")'); await page.waitForSelector("table.rgrid");
  const bf = page.locator("form.bulk");
  await bf.locator("input[name=from]").fill(add(70)); await bf.locator("input[name=to]").fill(add(72)); await bf.locator("input[name=rate]").fill("99");
  await bf.locator("button[type=submit]").click(); await page.waitForTimeout(600);
  const gq = await call(`/api/rates/grid?from=${add(70)}&days=3`);
  if (gq.types.find((t) => t.room_type_id === std).days[0].rate !== 9900) problems.push("grid: bulk rate was not applied to Standard");
  const q3 = await call(`/api/quote?room_type_id=${std}&from=${add(80)}&to=${add(81)}&adults=3`); // 2 adults included, 1 extra at 20.00 on top of the 80.00 rate
  if (q3.nights[0].rate !== q3.nights[0].base + 2000) problems.push(`pricing: a third adult did not add 20.00 (${JSON.stringify(q3.nights[0])})`);
  if (gq.types.find((t) => t.room_type_id === dlx).days[2].rate !== 9900) problems.push("grid: bulk rate was not applied to Deluxe");
  if (process.env.SHOTS) await shot("Rate-grid");
  visited += 2;
}
// guest data (#21): tags saved on the profile, a consent recorded and withdrawn with history, a companion added on the booking
{
  const gid = (await call("/api/guests?q=Priya"))[0].id;
  await page.click('nav.tabs button:text-is("Guests")'); await page.waitForSelector("text=Priya Sharma");
  await page.locator('tr:has-text("Priya Sharma") button:has-text("Open")').click(); await page.waitForSelector("text=Profile: Priya Sharma");
  await page.fill("input[name=tags]", "Vegetarian, early riser"); await page.click('button:has-text("Save guest")'); await page.waitForTimeout(500);
  if ((await call(`/api/guests/${gid}`)).guest.tags !== "vegetarian,early_riser") problems.push("guests: tags were not saved");
  await page.waitForSelector("text=Offers by email");
  await page.locator('tr:has-text("Offers by email") button:has-text("Record consent")').click(); await page.waitForSelector("dialog.modal[open]"); await page.fill("dialog.modal[open] input", "ticked on the form"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector('tr:has-text("Offers by email") .pill:has-text("granted")', { timeout: 4000 }).catch(() => problems.push("guests: consent grant not shown"));
  await page.locator('tr:has-text("Offers by email") button:has-text("Record withdrawal")').click(); await page.waitForSelector("dialog.modal[open]"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector('tr:has-text("Offers by email") .pill:has-text("withdrawn")', { timeout: 4000 }).catch(() => problems.push("guests: withdrawal not shown"));
  if ((await call(`/api/guests/${gid}/consents`)).history.filter((e) => e.purpose === "marketing_email").length !== 2) problems.push("guests: consent history should hold both events");
  if (process.env.SHOTS) await shot("Consent");
  const pr = (await call("/api/reservations?q=Priya"))[0];
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.locator('tr:has-text("Priya Sharma") button:has-text("Folio")').click(); await page.waitForSelector("text=Accompanying guests", { timeout: 4000 }).catch(() => problems.push("companions: card missing"));
  const cf = page.locator("form", { has: page.locator("input[name=relation]") }); await cf.locator("input[name=name]").fill("Rahul Sharma"); await cf.locator("input[name=relation]").fill("spouse"); await cf.locator("input[name=id_number]").fill("CMP-998877");
  await cf.locator("button[type=submit]").click(); await page.waitForSelector("td:text-is('Rahul Sharma')", { timeout: 4000 }).catch(() => problems.push("companions: not listed after adding"));
  if (!(await page.locator("td:text-is('••••8877')").count())) problems.push("companions: ID is not masked in the list");
  if (process.env.SHOTS) await shot("Companions");
  void pr; visited += 2;
}
// night audit pack page (#23): prints with the roll-forward and every control; looked at as a page, not just the JSON
{
  const pk = await browser.newPage({ viewport: { width: 900, height: 1200 } });
  pk.on("pageerror", (e) => problems.push("audit pack pageerror: " + e));
  await pk.context().addCookies((await page.context().cookies()));
  const res = await pk.goto(base + "/api/documents/audit-pack");
  if (!res.ok()) problems.push("audit pack: HTTP " + res.status());
  const text = await pk.locator("body").innerText();
  if (!/Ledger roll-forward/.test(text)) problems.push("audit pack: roll-forward section missing");
  if (/FAIL/.test(text)) problems.push("audit pack: a control FAILED on the demo book: " + text.split("\n").filter((l) => /FAIL/.test(l)).join(" | "));
  if (process.env.SHOTS) await pk.screenshot({ path: join(process.env.SHOTS, "Audit-pack.png"), fullPage: true });
  await pk.close(); visited += 1;
}
// card payment link and refund (#27) against the stand-in Stripe: create a link, the signed webhook posts the payment, refund it from the bill
{
  await call("/api/settings", "PUT", { public_base_url: base });
  const pr = await call("/api/reservations", "POST", { room_type_id: std, guest_name: "Link Guest", check_in: add(90), check_out: add(91) });
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.locator('tr:has-text("Link Guest") button:has-text("Folio")').click(); await page.waitForSelector("text=Card payment links", { timeout: 4000 }).catch(() => problems.push("payments: card links card missing"));
  await page.click("button:has-text('Create a card payment link')"); await page.waitForSelector("dialog.modal[open] input[name=amount]");
  await page.fill("dialog.modal[open] input[name=amount]", "25"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("dialog.modal[open] input[readonly]", { timeout: 4000 }).catch(() => problems.push("payments: link dialog did not appear"));
  if (!/checkout\.stripe\.test/.test(await page.locator("dialog.modal[open] input[readonly]").inputValue().catch(() => ""))) problems.push("payments: the link shown to the clerk is not the gateway's");
  if (process.env.SHOTS) await shot("Payment-link");
  await page.click("dialog.modal[open] button[type=submit]");
  const reqs = await call(`/api/folios/${(await call(`/api/reservations/${pr.id}`)).folios[0].id}/payment-requests`);
  const ev = JSON.stringify({ id: "evt_e2e", type: "checkout.session.completed", data: { object: { id: await (async () => (db.prepare("SELECT external_id e FROM payment_requests WHERE id = ?").get(reqs[0].id).e))(), payment_status: "paid", amount_total: 2500, payment_intent: "pi_e2e" } } });
  const t = Math.floor(Date.now() / 1000), sig = `t=${t},v1=${createHmac("sha256", "whsec_e2e").update(`${t}.${ev}`).digest("hex")}`;
  const wh = await fetch(base + "/api/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": sig }, body: ev });
  if (!wh.ok) problems.push("payments: webhook refused " + wh.status);
  const bad = await fetch(base + "/api/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" }, body: ev });
  if (bad.status !== 401) problems.push("payments: a bad signature was not refused (" + bad.status + ")");
  await page.locator('tr:has-text("Link Guest") button:has-text("Folio")').click().catch(() => {}); await page.waitForTimeout(300);
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.locator('tr:has-text("Link Guest") button:has-text("Folio")').click(); await page.waitForSelector("button:has-text('Refund')", { timeout: 4000 }).catch(() => problems.push("payments: no Refund button after the payment arrived"));
  await page.click("button:has-text('Refund')"); await page.waitForSelector("dialog.modal[open] input"); await page.fill("dialog.modal[open] input", "10"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("td:text-is('$10.00')", { timeout: 4000 }).catch(() => problems.push("payments: refunded amount not shown"));
  if (await page.locator("td:has-text('−−')").count() || await page.locator("td:has-text('--')").count()) problems.push("folio: a refund line shows a double minus");
  if (process.env.SHOTS) await shot("Payment-refund");
  const after = await call(`/api/folios/${reqs[0] ? (await call(`/api/reservations/${pr.id}`)).folios[0].id : 0}`);
  if (after.balance !== -1500) problems.push(`payments: balance after paying 25.00 and refunding 10.00 should be -15.00 (got ${after.balance})`);
  visited += 1;
}
// rate plan with a cancellation policy, added through the Setup form
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rooms & rates")');
  await page.waitForSelector("text=Cancellation and deposit", { timeout: 4000 }).catch(() => problems.push("setup: rate plan policy column missing"));
  const form = page.locator("form", { has: page.locator("input[name=cancel_free_hours]") });
  await form.locator("input[name=code]").fill("E2EFLEX"); await form.locator("input[name=name]").fill("E2E flexible"); await form.locator("input[name=cancel_free_hours]").fill("48");
  await form.locator("select[name=cancel_fee_kind]").selectOption("first_night"); await form.locator("button[type=submit]").click();
  await page.waitForSelector("td:has-text('free until 48 h before; then first night')", { timeout: 4000 }).catch(() => problems.push("setup: new rate plan policy not shown"));
  visited += 1;
}
// hotel default terms and plan editing (#20): edit the default in a dialog, see the sentence change, edit an existing plan
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Hotel & tax")');
  await page.waitForSelector("text=Cancellation, no-show and deposit terms (hotel default)", { timeout: 4000 }).catch(() => problems.push("setup: default terms card missing"));
  await page.click("button:has-text('Edit default terms')"); await page.waitForSelector("dialog.modal[open] input[name=cancel_free_hours]");
  await page.fill("dialog.modal[open] input[name=cancel_free_hours]", "72"); await page.locator("dialog.modal[open] select[name=cancel_fee_kind]").selectOption("first_night"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("p:has-text('3 days before arrival')", { timeout: 4000 }).catch(() => problems.push("setup: default terms sentence did not update"));
  if (process.env.SHOTS) await shot("Default-terms");
  await page.click('nav.subtabs button:text-is("Rooms & rates")');
  await page.locator('tr:has-text("E2EFLEX") button:has-text("Edit")').click(); await page.waitForSelector("dialog.modal[open] input[name=name]");
  await page.fill("dialog.modal[open] input[name=name]", "E2E flexible plus"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("td:text-is('E2E flexible plus')", { timeout: 4000 }).catch(() => problems.push("setup: edited rate plan name not shown"));
  visited += 1;
}
// promo code: created in Setup, used on the public booking page (discounted price shown)
{
  const form = page.locator("form", { has: page.locator("input[name=max_uses]") });
  await form.locator("input[name=code]").fill("E2E15"); await form.locator("input[name=value]").fill("15"); await form.locator("button[type=submit]").click();
  await page.waitForSelector("td:text-is('E2E15')", { timeout: 4000 }).catch(() => problems.push("setup: promo code did not appear"));
  const g = await browser.newPage({ viewport: { width: 390, height: 844 } });
  g.on("pageerror", (e) => problems.push("promo pageerror: " + e));
  await g.goto(base + "/book.html"); await g.waitForSelector("h1");
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  await g.fill("#from", d(80)); await g.fill("#to", d(82)); await g.fill("#promo", "e2e15"); await g.click('button:has-text("Check availability")');
  await g.waitForSelector("s.muted", { timeout: 4000 }).catch(() => problems.push("booking: promo did not show a struck-through list price"));
  await g.close(); visited += 1;
}
// duplicate profiles: two bookings with the same email and near name show up under Guests
{
  const apiPost = (path, body) => page.evaluate(([u, b]) => fetch(u, { method: "POST", headers: { "content-type": "application/json", "x-hotel-csrf": "1" }, body: JSON.stringify(b) }).then((r) => r.json()), [path, body]);
  const mk = (name) => apiPost("/api/reservations", { room_type_id: 1, guest_name: name, email: "dup-e2e@example.test", check_in: new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10), check_out: new Date(Date.now() + 61 * 864e5).toISOString().slice(0, 10) });
  await mk("Dupe Tester"); await mk("Dupe Tester");
  await page.click('nav.tabs button:text-is("Guests")');
  const seen = await page.waitForSelector("text=Possible duplicate profiles", { timeout: 4000 }).then(() => true).catch(() => false);
  if (!seen) problems.push("guests: duplicate card missing"); else { await page.click('button:has-text("Merge Dupe Tester")'); await page.click('dialog[open] button[type=submit]'); await page.waitForSelector("text=Possible duplicate profiles", { state: "detached", timeout: 4000 }).catch(() => problems.push("guests: merge did not clear the duplicate card")); visited += 1; }
}
// display preferences: large text makes buttons at least 44 px, compact tightens tables, both persist across reload
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Users & security")');
  const form = page.locator("form", { has: page.locator("select[name=density]") });
  await form.locator("select[name=density]").selectOption("compact"); await form.locator("select[name=large]").selectOption("1"); await form.locator("button[type=submit]").click();
  await page.waitForTimeout(300);
  const flags = await page.evaluate(() => [document.documentElement.classList.contains("dense"), document.documentElement.classList.contains("large")]);
  if (!flags[0] || !flags[1]) problems.push("display: density/large classes not applied");
  const h44 = await page.evaluate(() => Math.min(...[...document.querySelectorAll("button.btn.sm")].map((b) => b.getBoundingClientRect().height)));
  if (h44 < 43.5) problems.push(`display: large mode left a ${h44}px button (needs 44)`);
  await page.reload(); await page.waitForSelector("nav.tabs");
  if (!(await page.evaluate(() => document.documentElement.classList.contains("large")))) problems.push("display: large mode did not persist after reload");
  if (process.env.SHOTS) await shot("Display-large");
  await page.evaluate(() => localStorage.removeItem("hotel_display")); await page.reload(); await page.waitForSelector("nav.tabs"); visited += 1;
}
// sessions panel under Setup > Account
{
  await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Users & security")');
  const ok = await page.waitForSelector("text=Where you are signed in", { timeout: 4000 }).then(() => true).catch(() => false);
  if (!(await page.locator("text=Custom roles").count())) problems.push("setup: custom roles card missing");
  else { await page.click('button:has-text("New role")'); await page.waitForSelector("dialog[open] input[name=name]"); await page.fill("dialog[open] input[name=name]", "E2E Cashier"); await page.check('dialog[open] input[name="p:folio"]'); await page.click('dialog[open] button[type=submit]');
    await page.waitForSelector("td:text-is('E2E Cashier')", { timeout: 4000 }).catch(() => problems.push("setup: new custom role did not appear")); }
  if (!ok) problems.push("setup: signed-in devices card missing");
  else { if (!(await page.locator("text=this device").count())) problems.push("setup: current session not marked"); if (process.env.SHOTS) await shot("Setup-sessions"); visited += 1; }
}
// four-eyes approvals: a desk clerk's large discount waits; the owner approves one and rejects one from the Front desk screen
{
  await call("/api/users", "POST", { username: "e2eclerk", name: "E2E Clerk", role: "front_desk", password: "clerk-pass-12345" });
  const ctx = await browser.newContext(); const clerk = await ctx.newPage();
  clerk.on("pageerror", (e) => problems.push("clerk pageerror: " + e));
  const H = { "x-hotel-csrf": "1", "content-type": "application/json" };
  const li = await ctx.request.post(base + "/api/login", { headers: H, data: { username: "e2eclerk", password: "clerk-pass-12345" } });
  if (!li.ok()) problems.push("approvals: clerk could not sign in " + li.status());
  if ((await li.json()).user?.must_change_password) await ctx.request.post(base + "/api/me/password", { headers: H, data: { current: "clerk-pass-12345", password: "clerk-pass-67890-new" } });
  await clerk.goto(base + "/"); await clerk.waitForSelector("nav.tabs", { timeout: 5000 });
  const ask = (reason) => clerk.evaluate(([f, r]) => fetch(`/api/folios/${f}/discount`, { method: "POST", headers: { "content-type": "application/json", "x-hotel-csrf": "1" }, body: JSON.stringify({ amount: 5000, reason: r, description: "Goodwill" }) }).then(async (x) => [x.status, await x.json()]), [a.folio_id, reason]);
  const [st1] = await ask("e2e approve me"); const [st2] = await ask("e2e reject me");
  if (st1 !== 202 || st2 !== 202) problems.push(`approvals: a clerk's large discount should wait for approval (got ${st1}, ${st2})`);
  await ctx.close();
  await page.click('nav.tabs button:text-is("Front desk")');
  await page.waitForSelector("text=Waiting for approval", { timeout: 4000 }).catch(() => problems.push("approvals: card missing on the Front desk"));
  const lines = async () => (await call(`/api/folios/${a.folio_id}`)).lines.filter((l) => /Goodwill/.test(l.description)).length;
  const before = await lines();
  await page.locator('tr:has-text("e2e approve me") button:has-text("Approve")').click(); await page.waitForTimeout(700);
  if ((await lines()) !== before + 1) problems.push("approvals: approving did not post the discount");
  await page.locator('tr:has-text("e2e reject me") button:has-text("Reject")').click();
  await page.waitForSelector("dialog.modal[open] textarea, dialog.modal[open] input", { timeout: 3000 }).catch(() => problems.push("approvals: reject did not ask for a reason"));
  await page.fill("dialog.modal[open] textarea, dialog.modal[open] input:not([type=hidden])", "not agreed"); await page.click("dialog.modal[open] button[type=submit]"); await page.waitForTimeout(700);
  if ((await lines()) !== before + 1) problems.push("approvals: rejecting changed the folio");
  if (await page.locator('tr:has-text("e2e reject me")').count()) problems.push("approvals: rejected request is still listed");
  if (process.env.SHOTS) await shot("Approvals");
  const log = (await call("/api/audit-log?limit=200")).map?.((x) => x.action) ?? [];
  visited += 1;
}
// identity data: "Show full ID details" asks for a purpose, shows the values, and the view is audited
{
  const gid = (await call("/api/guests?q=Mei%20Tanaka"))[0].id;
  await call(`/api/guests/${gid}`, "PATCH", { passport_no: "E2E-P-7788", id_number: "ID-5566" });
  await page.click('nav.tabs button:text-is("Guests")'); await page.waitForSelector("text=Mei Tanaka");
  await page.locator('tr:has-text("Mei Tanaka") button:has-text("Open")').click(); await page.waitForSelector("text=Profile: Mei Tanaka");
  const shown = await page.locator("input[name=passport_no]").inputValue();
  if (shown.includes("E2E-P-7788")) problems.push("guests: passport number is shown in full without a reveal");
  await page.click('button:has-text("Show full ID details")');
  await page.waitForSelector("dialog.modal[open]", { timeout: 3000 }).catch(() => problems.push("guests: reveal did not ask for a purpose"));
  await page.fill("dialog.modal[open] textarea, dialog.modal[open] input:not([type=hidden])", "e2e check"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("dialog[open]:has-text('E2E-P-7788')", { timeout: 4000 }).catch(() => problems.push("guests: full ID details not shown after giving a purpose"));
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "ID-reveal.png") });
  await page.keyboard.press("Escape");
  const audits = JSON.stringify(await call("/api/audit-log?limit=100").catch(() => []));
  if (!/pii\.view/.test(audits)) problems.push("guests: the reveal was not written to the audit log");
  visited += 1;
}
await page.goto(base + "/book.html"); await page.waitForSelector("h1");
const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
mobile.on("pageerror", (e) => problems.push("mobile pageerror: " + e));
await mobile.goto(base + "/book.html"); await mobile.waitForSelector("h1");
if (await mobile.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) problems.push("book.html overflows horizontally on a phone");
// public booking: search -> select -> hold (countdown) -> confirm
{
  const guest = await browser.newPage({ viewport: { width: 390, height: 844 } });
  guest.on("pageerror", (e) => problems.push("booking pageerror: " + e));
  guest.on("console", (m) => { if (m.type() === "error") problems.push("booking console: " + m.text()); });
  await guest.goto(base + "/book.html"); await guest.waitForSelector("h1");
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  await guest.fill("#from", d(40)); await guest.fill("#to", d(42)); await guest.click('button:has-text("Check availability")');
  await guest.waitForSelector('button:has-text("Add room")'); await guest.click('button:has-text("Add room")');
  await guest.fill("#gn", "E2E Online Guest"); await guest.fill("#em", "e2e-online@example.test"); await guest.check("input[name=accept]");
  await guest.click('button:has-text("Hold these rooms")');
  await guest.waitForSelector("h1:has-text('Confirm your booking')", { timeout: 4000 }).catch(() => problems.push("booking: no hold step after submitting details"));
  if (process.env.SHOTS) await guest.screenshot({ path: join(process.env.SHOTS, "booking-hold-390.png") });
  if (!(await guest.locator("text=Time left").count())) problems.push("booking: hold countdown missing");
  await guest.click('button:has-text("Confirm booking")');
  await guest.waitForSelector("h1:has-text('Booking confirmed')", { timeout: 4000 }).catch(() => problems.push("booking: confirm did not complete"));
  if (await guest.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) problems.push("booking flow overflows on a phone");
  visited += 1;
}
// booking engine (#33): an extra offered online is chosen on the embedded booking page; the hotel's own site may frame it, nobody else may
{
  const pkg = (await call("/api/packages")).find((x) => x.code === "BKFST");
  await call(`/api/packages/${pkg.id}/online`, "POST", { online: true });
  await call("/api/settings", "PUT", { embed_origins: "https://www.myhotel.test" });
  const hdr = await fetch(base + "/book.html"); const csp = hdr.headers.get("content-security-policy") ?? "";
  if (!/frame-ancestors https:\/\/www\.myhotel\.test/.test(csp)) problems.push("embed: the listed site is not allowed to frame the booking page: " + csp.slice(-120));
  if (hdr.headers.get("x-frame-options")) problems.push("embed: X-Frame-Options still blocks the listed site");
  const idxH = await fetch(base + "/"); if (!/frame-ancestors 'none'/.test(idxH.headers.get("content-security-policy") ?? "") || idxH.headers.get("x-frame-options") !== "DENY") problems.push("embed: the staff app became frameable");
  const g = await browser.newPage({ viewport: { width: 420, height: 900 } });
  g.on("pageerror", (e) => problems.push("embed pageerror: " + e));
  await g.goto(base + "/book.html?embed=1"); await g.waitForSelector("h1");
  if (!(await g.evaluate(() => document.documentElement.classList.contains("embed")))) problems.push("embed: page did not switch to the embedded look");
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  await g.fill("#from", d(110)); await g.fill("#to", d(112)); await g.click('button:has-text("Check availability")');
  await g.waitForSelector('button:has-text("Add room")'); await g.click('button:has-text("Add room")');
  await g.fill("#gn", "Extras Guest"); await g.fill("#em", "extras@example.test"); await g.check("input[name=accept]");
  await g.waitForSelector("text=Add to your stay", { timeout: 3000 }).catch(() => problems.push("booking: no extras offered online"));
  await g.check("input[name=extra]"); if (process.env.SHOTS) await g.screenshot({ path: join(process.env.SHOTS, "booking-extras-embed.png") });
  await g.click('button:has-text("Hold these rooms")'); await g.waitForSelector("h1:has-text('Confirm your booking')", { timeout: 4000 }); await g.click('button:has-text("Confirm booking")');
  await g.waitForSelector("h1:has-text('Booking confirmed')", { timeout: 4000 }).catch(() => problems.push("booking: confirmation with an extra did not complete"));
  const mine = (await call("/api/reservations?q=Extras%20Guest"))[0];
  if (!mine || !(await call(`/api/reservations/${mine.id}/packages`)).some((x) => x.code === "BKFST" && x.mode === "extra")) problems.push("booking: the chosen extra is not on the booking");
  await g.close(); visited += 1;
}
// booking engine (#33): two rooms in one booking, language switcher with a visible draft flag, display-only currency, server-computed total
{
  await call("/api/settings", "PUT", { display_currency_rates: "EUR 0.9" });
  const g = await browser.newPage({ viewport: { width: 390, height: 900 } });
  g.on("pageerror", (e) => problems.push("multi pageerror: " + e));
  g.on("console", (m) => { if (m.type() === "error") problems.push("multi console: " + m.text()); });
  await g.goto(base + "/book.html"); await g.waitForSelector("h1");
  const d = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  await g.fill("#from", d(130)); await g.fill("#to", d(132)); await g.click('button:has-text("Check availability")');
  await g.waitForSelector('button:has-text("Add room")');
  await g.locator('button:has-text("Add room")').first().click(); await g.locator('button:has-text("Add room")').first().click();
  await g.waitForSelector("#cart .cartrow >> nth=1");
  await g.waitForSelector("#quote table.quote", { timeout: 4000 }).catch(() => problems.push("multi: the server quote did not appear"));
  const totalEn = await g.locator("#quote tr.total td.num").innerText();
  await g.selectOption("#cur", "EUR"); await g.waitForTimeout(200);
  const totalUsd = await g.locator("#quote tr.total td.num").innerText();
  if (totalEn === totalUsd || !/€|EUR/.test(totalUsd)) problems.push(`multi: display currency did not change the shown total (${totalEn} vs ${totalUsd})`);
  if (!(await g.locator("#charged-note").count()) || !/charged in/i.test(await g.locator("#charged-note").innerText())) problems.push("multi: the page does not say charging stays in the hotel currency");
  await g.selectOption("#cur", await g.locator("#cur option").first().getAttribute("value"));
  await g.selectOption("#lang", "es"); await g.waitForSelector(".draft", { timeout: 3000 }).catch(() => problems.push("language: no visible draft flag on a machine-written translation"));
  if (!(await g.locator("text=Sus habitaciones").count())) problems.push("language: Spanish strings were not applied");
  if (process.env.SHOTS) await g.screenshot({ path: join(process.env.SHOTS, "booking-multi-es-390.png"), fullPage: true });
  await g.selectOption("#lang", "en");
  await g.fill("#gn", "Multi Room Guest"); await g.fill("#em", "multi-e2e@example.test"); await g.check("input[name=accept]");
  await g.click('button:has-text("Hold these rooms")'); await g.waitForSelector("h1:has-text('Confirm your booking')", { timeout: 4000 });
  await g.click('button:has-text("Confirm booking")');
  await g.waitForSelector("h1:has-text('Booking confirmed')", { timeout: 4000 }).catch(() => problems.push("multi: confirmation did not complete"));
  const rows = (await call("/api/reservations?q=Multi%20Room%20Guest")).filter((x) => x.booking_ref);
  if (rows.length !== 2 || new Set(rows.map((x) => x.booking_ref)).size !== 1) problems.push("multi: the two rooms are not linked under one booking reference " + JSON.stringify(rows.map((x) => x.booking_ref)));
  else {
    const one = await call(`/api/reservations/${rows[0].id}`); if (one.linked?.length !== 1) problems.push("multi: the reservation does not list its linked room");
    await page.goto(base + "/"); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForTimeout(300);
    await page.fill("input[name=q]", "Multi Room Guest"); await page.press("input[name=q]", "Enter"); await page.waitForTimeout(500);
    if (!(await page.locator(`tr:has-text("${rows[0].booking_ref}")`).count())) problems.push("multi: the desk list does not show the booking reference");
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "desk-multi-room.png") });
    await page.locator('tr:has-text("Multi Room Guest") button:has-text("Cancel all rooms")').first().click(); await page.fill("dialog[open] input[name=reason]", "e2e"); await page.click("dialog[open] button[type=submit]"); await page.waitForTimeout(600);
    const after = (await call("/api/reservations?q=Multi%20Room%20Guest")).map((x) => x.status);
    if (after.some((x) => x !== "cancelled")) problems.push("multi: Cancel all rooms did not cancel every room " + after);
  }
  await g.close(); visited += 1;
}
// metasearch feed: its own token, JSON and XML, closed without it
{
  const tok = (await call("/api/metasearch/token", "POST")).token;
  const j = await (await fetch(`${base}/api/feed/metasearch?token=${tok}&days=3`)).json();
  if (!/Not tested against Google/.test(j.notice) || !j.room_types?.length || j.room_types[0].nights.length !== 3) problems.push("metasearch: JSON feed is wrong " + JSON.stringify(j).slice(0, 160));
  const xr = await fetch(`${base}/api/feed/metasearch?token=${tok}&days=3&format=xml`);
  if (!/application\/xml/.test(xr.headers.get("content-type") ?? "") || !(await xr.text()).includes("<night ")) problems.push("metasearch: XML feed is wrong");
  if ((await fetch(`${base}/api/feed/metasearch?token=nope`)).status !== 404) problems.push("metasearch: the feed answered without the right token");
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Channels & messages")'); await page.waitForTimeout(400);
  const sub = page.locator('nav.subtabs button', { hasText: /^Online booking$/ }); if (await sub.count()) await sub.first().click();
  await page.waitForTimeout(400);
  if (!(await page.locator("text=Metasearch price feed").count())) problems.push("metasearch: the Setup card is missing");
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "setup-metasearch.png"), fullPage: true });
  await call("/api/metasearch/token", "DELETE"); visited += 1;
}
// #26 / #20: plan selector and undo on the rate grid, a contract rate, a payment schedule and a terms override on a booking
{
  const dd = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rate grid")');
  await page.waitForSelector("select[aria-label='Rate plan shown and edited']", { timeout: 4000 }).catch(() => problems.push("rate grid: no rate plan selector"));
  const std3 = (await call("/api/room-types"))[0];
  await call("/api/rates/bulk", "POST", { room_type_ids: [std3.id], from: dd(300), to: dd(301), rate: 31100 });
  await page.reload(); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Setup")'); await page.click('nav.subtabs button:text-is("Rate grid")');
  await page.waitForSelector("text=Last change:", { timeout: 4000 }).catch(() => problems.push("rate grid: last bulk change not shown"));
  await page.click('button:text-is("Undo the last bulk change")'); await page.waitForTimeout(500);
  if ((await call("/api/rates/edits"))[0].undone_at == null) problems.push("rate grid: undo did not undo");
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "rate-grid-undo.png"), fullPage: true });
  // contract rate + company booking
  const acct = await call("/api/accounts", "POST", { name: "E2E Corp", type: "corporate" });
  await page.click('nav.tabs button:text-is("Accounts")'); await page.waitForSelector("text=Negotiated (contract) rates", { timeout: 4000 }).catch(() => problems.push("accounts: contract rates card missing"));
  await call(`/api/accounts/${acct.id}/rates`, "POST", { room_type_id: std3.id, start_date: dd(0), end_date: dd(400), amount: 6100 });
  const cb = await call("/api/reservations", "POST", { room_type_id: std3.id, guest_name: "Corp Traveller", account_id: acct.id, check_in: dd(200), check_out: dd(201) });
  if ((await call(`/api/reservations/${cb.id}`)).rate_per_night !== 6100) problems.push("accounts: the contract rate was not used for the booking");
  // schedule and terms on the booking's folio screen
  await page.click('nav.tabs button:text-is("Front desk")'); await page.waitForSelector("th.sortable");
  await page.fill("input[name=q]", "Corp Traveller"); await page.press("input[name=q]", "Enter"); await page.waitForTimeout(500);
  await page.locator('tr:has-text("Corp Traveller") button:has-text("Folio")').click(); await page.waitForSelector("text=Payment schedule", { timeout: 4000 }).catch(() => problems.push("folio: payment schedule card missing"));
  await page.click('button:text-is("Set a payment schedule")'); await page.fill("dialog.modal[open] textarea[name=lines]", `${dd(150)}, 20.00, Deposit`); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("td:text-is('Deposit')", { timeout: 4000 }).catch(() => problems.push("folio: schedule not shown after saving"));
  await page.click('button:text-is("Change this booking\'s terms")'); await page.fill("dialog.modal[open] input[name=reason]", "e2e VIP"); await page.fill("dialog.modal[open] input[name=deposit_bp]", "25"); await page.click("dialog.modal[open] button[type=submit]");
  await page.waitForSelector("td:text-is('e2e VIP')", { timeout: 4000 }).catch(() => problems.push("folio: terms change not logged on screen"));
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "folio-schedule-terms.png"), fullPage: true });
  visited += 1;
}
// #21 / #17: companions on the online pre-check-in page, room preferences and connecting rooms on the booking page
{
  const dd = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const rooms = await call("/api/rooms"); const std2 = rooms.filter((x) => x.room_type === "Standard");
  await call(`/api/rooms/${std2[0].id}/features`, "PUT", { features: "e2e_quiet" }).catch(() => {});
  const g = await browser.newPage({ viewport: { width: 390, height: 900 } });
  g.on("pageerror", (e) => problems.push("prefs pageerror: " + e)); g.on("console", (m) => { if (m.type() === "error") problems.push("prefs console: " + m.text()); });
  await g.goto(base + "/book.html"); await g.waitForSelector("h1");
  await g.fill("#from", dd(150)); await g.fill("#to", dd(152)); await g.click('button:has-text("Check availability")'); await g.waitForSelector('button:has-text("Add room")');
  await g.locator('button:has-text("Add room")').first().click(); await g.waitForSelector("input[name=pref]", { timeout: 3000 }).catch(() => problems.push("prefs: no room preferences offered although a room carries a tag"));
  await g.check("input[name=pref]"); await g.fill("#gn", "Pref Guest"); await g.fill("#em", "pref-e2e@example.test"); await g.check("input[name=accept]");
  await g.click('button:has-text("Hold")'); await g.waitForSelector("h1:has-text('Confirm your booking')", { timeout: 4000 }); await g.click('button:has-text("Confirm booking")'); await g.waitForSelector("h1:has-text('Booking confirmed')", { timeout: 4000 });
  const pr = (await call("/api/reservations?q=Pref%20Guest"))[0]; const prd = await call(`/api/reservations/${pr.id}`);
  if (!/e2e_quiet/.test(prd.prefs ?? "")) problems.push("prefs: the chosen preference is not on the booking " + prd.prefs);
  // pre-check-in with a companion
  const token = prd.checkin_token; const ci = await browser.newPage({ viewport: { width: 390, height: 900 } });
  ci.on("pageerror", (e) => problems.push("precheckin pageerror: " + e)); ci.on("console", (m) => { if (m.type() === "error") problems.push("precheckin console: " + m.text()); });
  await ci.goto(`${base}/checkin.html?t=${token}`); await ci.waitForSelector("h1"); await ci.waitForSelector("#name", { timeout: 4000 }).catch(async () => problems.push("precheckin page did not show the form"));
  if (/\bnull\b|\[object/.test(await ci.locator("#app").innerText())) problems.push("precheckin page shows raw null or [object ...] text");
  await ci.fill("#name", "Pref Guest"); await ci.click('button:has-text("Add a person")'); await ci.fill("input[name=cname]", "Little Companion"); await ci.fill("input[name=cage]", "7"); await ci.fill("input[name=cnationality]", "Spanish");
  await ci.check("input[name=consent]"); await ci.check("input[name=companions_ok]");
  if (process.env.SHOTS) await ci.screenshot({ path: join(process.env.SHOTS, "precheckin-companion-390.png"), fullPage: true });
  await ci.click('button:has-text("Submit registration")'); await ci.waitForSelector("h1:has-text('Thank you')", { timeout: 4000 }).catch(() => problems.push("precheckin: submitting with a companion did not complete"));
  if (!(await call(`/api/reservations/${pr.id}/companions`)).some((c) => c.name === "Little Companion")) problems.push("precheckin: the companion was not saved");
  if (await ci.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) problems.push("precheckin overflows on a phone");
  await g.close(); await ci.close(); visited += 1;
}
// Channex adapter (#32): mapping screen, honest label, health alert on the dashboard (no API key on this server, so it must say so)
{
  await page.goto(base + "/"); await page.waitForSelector("nav.tabs"); await page.click('nav.tabs button:text-is("Channels & messages")'); await page.waitForTimeout(300);
  await page.locator("nav.subtabs button", { hasText: /^Channel manager link$/ }).click(); await page.waitForSelector("text=Channex channel manager");
  if (!(await page.locator("text=never been run against Channex").count())) problems.push("channex: the card does not say it was never run against Channex");
  if (!(await page.locator("text=NOT set").count())) problems.push("channex: the card does not say the API key is missing");
  await page.fill("input[name=property_id]", "716305c4-561a-4561-a187-7f5b8aeb5920"); await page.selectOption("select[name=enabled]", "1");
  await page.locator('input[aria-label^="Channex id for"]').first().fill("994d1375-dbbd-4072-8724-b2ab32ce781b");
  await page.click('button:text-is("Save mapping")'); await page.waitForTimeout(600);
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "channex-card.png"), fullPage: true });
  const map = await call("/api/channex"); if (!map.enabled || map.rooms.filter((r) => r.remote_id).length !== 1) problems.push("channex: the mapping was not saved " + JSON.stringify(map.rooms.map((r) => r.remote_id)));
  await page.click('nav.tabs button:text-is("Dashboard")'); await page.waitForTimeout(500);
  if (!(await page.locator("text=Channel manager (Channex)").count())) problems.push("channex: no dashboard alert although the link is on and cannot work");
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "channex-dashboard-alert.png") });
  await call("/api/channex", "PUT", { enabled: false }); visited += 1;
}
await browser.close(); server.close(); fakeStripe.close();
console.log(`visited ${visited} screens`);
if (problems.length) { console.error("PROBLEMS:\n" + [...new Set(problems)].join("\n")); process.exit(1); }
console.log("e2e ok: no console errors, CSP violations, server errors or horizontal overflow");
