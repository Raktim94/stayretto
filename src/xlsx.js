// Minimal .xlsx reader with no dependencies (#18): a zip container (node:zlib inflates), a workbook with ONE plain sheet, shared or inline strings, numbers, dates.
// It refuses everything else with a plain message: old .xls, encrypted files, macros, zip64, several sheets, anything oversized or malformed.
// It never evaluates formulas (it reads the value Excel last saved) and never writes files.
import { inflateRawSync } from "node:zlib";
import { AppError } from "./db.js";

export class XlsxError extends AppError { constructor(m) { super(m, 400, "bad_request"); } }
const LIMITS = { file: 700_000, part: 8_000_000, entries: 200, rows: 2000, cells: 100_000 };

const u16 = (b, o) => b.readUInt16LE(o), u32 = (b, o) => b.readUInt32LE(o);
const unesc = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
  const k = e.toLowerCase();
  if (k === "amp") return "&"; if (k === "lt") return "<"; if (k === "gt") return ">"; if (k === "quot") return '"'; if (k === "apos") return "'";
  const n = k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
  return Number.isInteger(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
});

function zipEntries(buf) {
  if (buf.length < 22) throw new XlsxError("That file is empty or not an Excel .xlsx file.");
  if (u32(buf, 0) === 0xe011cfd0) throw new XlsxError("This is an old Excel (.xls) or a password-protected workbook. Open it in Excel and save it as .xlsx without a password, or as CSV.");
  if (u32(buf, 0) !== 0x04034b50) throw new XlsxError("That file is not an Excel .xlsx workbook. Save the list as .xlsx or CSV.");
  let eocd = -1; for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (u32(buf, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new XlsxError("The .xlsx file is damaged (no directory).");
  const count = u16(buf, eocd + 10), cdOff = u32(buf, eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff) throw new XlsxError("Zip64 workbooks are not supported. Save a smaller .xlsx.");
  if (count > LIMITS.entries) throw new XlsxError("The workbook has too many parts to be a simple rooming list.");
  const out = new Map(); let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || u32(buf, p) !== 0x02014b50) throw new XlsxError("The .xlsx file is damaged (bad directory).");
    const flags = u16(buf, p + 8), method = u16(buf, p + 10), csize = u32(buf, p + 20), usize = u32(buf, p + 24), nlen = u16(buf, p + 28), elen = u16(buf, p + 30), clen = u16(buf, p + 32), lho = u32(buf, p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    if (flags & 1) throw new XlsxError("The workbook is encrypted. Save it without a password.");
    out.set(name, { method, csize, usize, lho }); p += 46 + nlen + elen + clen;
  }
  return out;
}

function part(buf, entries, name, { optional = false } = {}) {
  const e = entries.get(name);
  if (!e) { if (optional) return null; throw new XlsxError(`This does not look like a normal Excel workbook (missing ${name}).`); }
  if (e.usize > LIMITS.part) throw new XlsxError("The workbook is too large to be a rooming list.");
  if (e.lho + 30 > buf.length || u32(buf, e.lho) !== 0x04034b50) throw new XlsxError("The .xlsx file is damaged (bad entry).");
  const start = e.lho + 30 + u16(buf, e.lho + 26) + u16(buf, e.lho + 28);
  if (start + e.csize > buf.length) throw new XlsxError("The .xlsx file is damaged (truncated).");
  const raw = buf.subarray(start, start + e.csize);
  if (e.method === 0) return raw.toString("utf8");
  if (e.method !== 8) throw new XlsxError("The workbook uses a compression method that is not supported.");
  try { return inflateRawSync(raw, { maxOutputLength: LIMITS.part }).toString("utf8"); } catch { throw new XlsxError("The .xlsx file is damaged or unreasonably large."); }
}

const colIndex = (ref) => { let n = 0; for (const ch of /^[A-Z]+/.exec(ref)?.[0] ?? "") n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
const DATE_BUILTIN = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** Rows of text from the only sheet of an .xlsx. Dates become YYYY-MM-DD. Throws XlsxError with a message fit to show the user. */
export function readXlsx(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length > LIMITS.file) throw new XlsxError("The workbook is larger than 700 KB. A rooming list should be much smaller; remove pictures and extra data.");
  const entries = zipEntries(buf);
  if ([...entries.keys()].some((n) => /vbaProject\.bin$/i.test(n))) throw new XlsxError("The workbook contains macros. Save a copy as a plain .xlsx (no macros) or as CSV.");
  const wb = part(buf, entries, "xl/workbook.xml");
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => m[0]);
  if (!sheets.length) throw new XlsxError("The workbook has no sheet.");
  if (sheets.length > 1) throw new XlsxError(`The workbook has ${sheets.length} sheets. Keep only the sheet with the rooming list (the first row must be the column names).`);
  const rid = /r:id="([^"]+)"/.exec(sheets[0])?.[1];
  const rels = part(buf, entries, "xl/_rels/workbook.xml.rels");
  const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((t) => new RegExp(`\\bId="${rid}"`).test(t));
  let target = /Target="([^"]+)"/.exec(rel ?? "")?.[1];
  if (!target) throw new XlsxError("The sheet could not be found in the workbook.");
  target = target.startsWith("/") ? target.slice(1) : "xl/" + target;
  if (!/^xl\/worksheets\/[\w.-]+\.xml$/.test(target)) throw new XlsxError("This workbook's first sheet is a chart or another kind of sheet, not a table of guests.");
  const date1904 = /date1904="(1|true)"/i.test(wb);
  const shared = [];
  const ss = part(buf, entries, "xl/sharedStrings.xml", { optional: true });
  if (ss) for (const si of ss.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(unesc([...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
  // which cell styles are dates
  const dateXf = new Set(); const st = part(buf, entries, "xl/styles.xml", { optional: true });
  if (st) {
    const custom = new Map([...st.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)].map((m) => [Number(m[1]), unesc(m[2])]));
    const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(st)?.[1] ?? "";
    [...xfs.matchAll(/<xf\b[^>]*>/g)].forEach((m, i) => { const id = Number(/numFmtId="(\d+)"/.exec(m[0])?.[1] ?? 0); const code = custom.get(id);
      if (DATE_BUILTIN.has(id) || (code && /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "")) && !/^general$/i.test(code))) dateXf.add(i); });
  }
  const sheet = part(buf, entries, target);
  const rows = []; let cells = 0;
  for (const rm of sheet.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (!rm[1]) continue;
    if (rows.length >= LIMITS.rows) throw new XlsxError("The sheet has too many rows for a rooming list (the limit is 2000; import 500 guests at a time).");
    const row = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      if (++cells > LIMITS.cells) throw new XlsxError("The sheet has too many cells.");
      const attrs = cm[1], inner = cm[2] ?? "", ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1]; if (!ref) continue;
      const t = /\bt="(\w+)"/.exec(attrs)?.[1] ?? "n", s = Number(/\bs="(\d+)"/.exec(attrs)?.[1] ?? 0), v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let val = "";
      if (t === "s") val = shared[Number(v)] ?? "";
      else if (t === "inlineStr") val = unesc([...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
      else if (t === "str") val = unesc(v ?? "");
      else if (t === "b") val = v === "1" ? "TRUE" : "FALSE";
      else if (t === "e") val = "";
      else if (v !== undefined) {
        const num = Number(v);
        val = dateXf.has(s) && Number.isFinite(num) && num >= 1 && num < 2958466 ? new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 30) + Math.floor(num) * 864e5).toISOString().slice(0, 10) : unesc(v);
      }
      row[colIndex(ref)] = String(val).trim();
    }
    for (let i = 0; i < row.length; i++) row[i] ??= "";
    if (row.some((c) => c !== "")) rows.push(row);
  }
  if (!rows.length) throw new XlsxError("The sheet is empty.");
  return rows;
}
