// Builds small .xlsx files for tests (a zip with stored or deflated parts). Options let tests make the unwanted kinds too.
import { crc32, deflateRawSync } from "node:zlib";

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function zip(files, { deflate = true, encrypt = false } = {}) {
  const parts = [], central = []; let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content), comp = deflate ? deflateRawSync(raw) : raw, nb = Buffer.from(name), crc = crc32(raw) >>> 0, flags = encrypt ? 1 : 0, method = deflate ? 8 : 0;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, comp);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    central.push(ch, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** rows: arrays of strings or numbers; { date: serial } marks a date cell. */
export function makeXlsx(rows, { sheets = 1, macros = false, deflate = true, inline = false, date1904 = false } = {}) {
  const sst = []; const idx = (s) => { let i = sst.indexOf(s); if (i < 0) { sst.push(s); i = sst.length - 1; } return i; };
  const col = (n) => String.fromCharCode(65 + n);
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => {
    if (v === "" || v == null) return `<c r="${col(j)}${i + 1}"/>`;
    if (typeof v === "object" && v.date !== undefined) return `<c r="${col(j)}${i + 1}" s="1"><v>${v.date}</v></c>`;
    if (typeof v === "number") return `<c r="${col(j)}${i + 1}"><v>${v}</v></c>`;
    return inline ? `<c r="${col(j)}${i + 1}" t="inlineStr"><is><t>${xml(v)}</t></is></c>` : `<c r="${col(j)}${i + 1}" t="s"><v>${idx(v)}</v></c>`;
  }).join("")}</row>`).join("")}</sheetData></worksheet>`;
  const wbSheets = Array.from({ length: sheets }, (_, i) => `<sheet name="Sheet${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("");
  const files = {
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${wbSheets}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships>${Array.from({ length: sheets }, (_, i) => `<Relationship Id="rId${i + 1}" Type="x" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    "xl/styles.xml": `<?xml version="1.0"?><styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": sheet,
  };
  for (let i = 2; i <= sheets; i++) files[`xl/worksheets/sheet${i}.xml`] = sheet;
  if (!inline) files["xl/sharedStrings.xml"] = `<?xml version="1.0"?><sst>${sst.map((s) => `<si><t>${xml(s)}</t></si>`).join("")}</sst>`;
  if (macros) files["xl/vbaProject.bin"] = "x";
  return zip(files, { deflate });
}
