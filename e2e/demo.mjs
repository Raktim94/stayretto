// Records a short walkthrough (book, check in, post a charge) of the real UI with demo data and writes docs/demo.gif.
// Needs Playwright and ffmpeg (neither is a dependency of the project):  PLAYWRIGHT_DIR=/path/to/playwright node e2e/demo.mjs
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { openDb, setSetting, addDays, businessDate } from "../src/db.js";
import { createUser } from "../src/auth.js";
import { createApp } from "../src/server.js";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_DIR ?? "playwright");
const tmp = mkdtempSync(join(tmpdir(), "demo-"));
const db = openDb(join(tmp, "hotel.db"));
createUser(db, { username: "owner", name: "Owner", role: "owner", password: "demo-owner-pass" });
setSetting(db, "hotel_name", "Demo Residency");
const std = Number(db.prepare("INSERT INTO room_types (name, base_rate) VALUES ('Standard', 8000)").run().lastInsertRowid);
for (const n of ["101", "102", "103"]) db.prepare("INSERT INTO rooms (number, room_type_id, floor) VALUES (?, ?, '1')").run(n, std);
db.prepare("INSERT INTO tax_rules (dept, name, min_unit, max_unit, rate_bp, components) VALUES ('room', 'Room tax (demo)', 0, NULL, 1000, ?)").run(JSON.stringify([{ name: "State tax", share_bp: 5000 }, { name: "Local tax", share_bp: 5000 }]));
const server = createServer(createApp(db)).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const today = businessDate(db);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: tmp, size: { width: 1280, height: 720 } } });
const page = await ctx.newPage();
const pause = (ms) => page.waitForTimeout(ms);
await page.goto(base + "/"); await pause(600);
await page.fill("input[name=username]", "owner"); await page.fill("input[name=password]", "demo-owner-pass"); await pause(400);
await page.click("button[type=submit]"); await page.waitForSelector("nav.tabs"); await pause(900);
await page.type("input[name=guest_name]", "Priya Sharma", { delay: 70 });
await page.type("input[name=phone]", "+91 98765 43210", { delay: 40 });
await page.fill("input[name=check_out]", addDays(today, 3)); await pause(700);
await page.click('button:has-text("Create reservation")'); await pause(1800);
const row = page.locator('tr:has-text("Priya Sharma")');
await row.locator('button:has-text("Check in")').click(); await pause(1500);
await row.locator('button:has-text("Folio")').click(); await pause(1200);
await page.fill('input[name=description]', "Laundry"); await page.fill('input[name=amount] >> nth=0', "4.50"); await pause(600);
await page.click('button:has-text("Post charge")'); await pause(1800);
await ctx.close(); await browser.close(); server.close();

const video = readdirSync(tmp).find((f) => f.endsWith(".webm"));
mkdirSync("docs", { recursive: true });
const src = join(tmp, video);
execFileSync("ffmpeg", ["-y", "-i", src, "-vf", "fps=8,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", "-loop", "0", "docs/demo.gif"], { stdio: "ignore" });
console.log("wrote docs/demo.gif");
