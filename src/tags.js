// Feature / preference tags ("sea_view", "king", "accessible"). Leaf module: db.js only.
import { AppError } from "./db.js";

export function cleanTags(input) {
  const list = Array.isArray(input) ? input : String(input ?? "").split(",");
  const out = [];
  for (const raw of list) {
    const t = String(raw).trim().toLowerCase().replace(/\s+/g, "_");
    if (!t) continue;
    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(t)) throw new AppError(`"${String(raw).slice(0, 30)}" is not a valid tag (letters, digits, - and _, up to 24 characters)`, 400, "bad_request");
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > 12) throw new AppError("At most 12 tags", 400, "bad_request");
  return out.join(",");
}
export const tagList = (s) => (s ? String(s).split(",").filter(Boolean) : []);
