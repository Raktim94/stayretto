import { createHash } from "node:crypto";
/** Hash that links an audit row to the one before it. Any edit, deletion or reordering breaks every later hash. */
export const auditHash = (prev, r) => createHash("sha256").update([prev, r.ts, r.user_id ?? "", r.action, r.entity, r.entity_id ?? "", r.detail ?? ""].join("\u001f")).digest("hex");
