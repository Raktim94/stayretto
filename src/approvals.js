// Four-eyes approvals (#15). A person without the `approve` permission who attempts a controlled action gets HTTP 202 and a
// pending request; a different person with `approve` accepts or rejects it, and only then is the action carried out.
// People who already hold `approve` (managers, owner) are not asked. A request can never be approved by the person who made it.
import { AppError, audit, getSetting, need, tx } from "./db.js";
import { can } from "./auth.js";

const EXPIRE_MS = 7 * 24 * 3600_000;
const handlers = new Map(); // kind -> (db, requester, approver, payload) => result
export const onApproved = (kind, fn) => handlers.set(kind, fn);

const asUser = (row) => ({ id: row.id, role: row.role, perms: row.perms ? JSON.parse(row.perms) : null });

/** Active people (other than `exceptId`) who can approve. Used by the four-eyes rule: it only binds when someone else can act. */
export function otherApprovers(db, exceptId) {
  return db.prepare("SELECT u.id, u.role, r.permissions perms FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.active = 1 AND u.id != ?").all(exceptId ?? 0)
    .filter((u) => can(asUser(u), "approve") || u.role === "owner");
}
export const canSelfApprove = (user) => can(user, "approve");

/**
 * Ask for approval. Throws a 202 `approval_required` error that carries the request id, which the API returns to the client.
 * Callers use it as: `if (!canSelfApprove(user) && needsApproval) requestApproval(...)`.
 */
export function requestApproval(db, user, kind, summary, payload) {
  need(handlers.has(kind), `Unknown approval kind ${kind}`);
  const dup = db.prepare("SELECT id FROM approvals WHERE status = 'pending' AND kind = ? AND requested_by = ? AND payload = ?").get(kind, user.id, JSON.stringify(payload));
  const id = dup?.id ?? Number(db.prepare("INSERT INTO approvals (kind, summary, payload, requested_by, requested_at) VALUES (?, ?, ?, ?, ?)").run(kind, summary, JSON.stringify(payload), user.id, new Date().toISOString()).lastInsertRowid);
  if (!dup) audit(db, user.id, "approval.request", "approval", id, { kind, summary });
  throw new AppError("This needs a manager's approval. It has been sent and will happen once approved.", 202, "approval_required", { approval_id: id, approval_status: "pending" });
}

function expireOld(db) {
  db.prepare("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND requested_at < ?").run(new Date(Date.now() - EXPIRE_MS).toISOString());
}

export function listApprovals(db, user, { status = "pending" } = {}) {
  expireOld(db);
  const all = can(user, "approve");
  const rows = db.prepare(`SELECT a.id, a.kind, a.summary, a.status, a.requested_at, a.decided_at, a.note, a.requested_by, ru.name requested_by_name, du.name decided_by_name
    FROM approvals a JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by
    WHERE (? = 'all' OR a.status = ?) AND (? = 1 OR a.requested_by = ?) ORDER BY a.id DESC LIMIT 100`).all(status, status, all ? 1 : 0, user.id);
  return rows.map((r) => ({ ...r, mine: r.requested_by === user.id, can_decide: all && r.status === "pending" && r.requested_by !== user.id }));
}
export const pendingCount = (db) => { expireOld(db); return db.prepare("SELECT COUNT(*) c FROM approvals WHERE status = 'pending'").get().c; };

export function decide(db, approver, id, approve, note = "") {
  return tx(db, () => {
    expireOld(db);
    const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
    need(a, "Request not found", 404, "not_found");
    need(a.status === "pending", `This request is already ${a.status}`, 409, "not_pending");
    need(a.requested_by !== approver.id, "You cannot approve your own request. Ask someone else.", 403, "four_eyes");
    if (!approve) need(typeof note === "string" && note.trim().length >= 3, "Say why you are rejecting it");
    let result = null;
    if (approve) {
      const requester = db.prepare("SELECT u.id, u.role, r.permissions perms FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ?").get(a.requested_by);
      need(requester, "The person who asked no longer exists", 409, "gone");
      result = handlers.get(a.kind)(db, asUser(requester), approver, JSON.parse(a.payload)) ?? {};
    }
    db.prepare("UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, note = ?, result = ? WHERE id = ?")
      .run(approve ? "approved" : "rejected", approver.id, new Date().toISOString(), String(note ?? "").slice(0, 300), JSON.stringify(result ?? {}), id);
    audit(db, approver.id, approve ? "approval.approve" : "approval.reject", "approval", id, { kind: a.kind, summary: a.summary, requested_by: a.requested_by, note: String(note ?? "").slice(0, 300) });
    return { id, status: approve ? "approved" : "rejected", result };
  });
}

export function cancelApproval(db, user, id) {
  const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
  need(a && a.requested_by === user.id, "Request not found", 404, "not_found");
  need(a.status === "pending", `This request is already ${a.status}`, 409, "not_pending");
  db.prepare("UPDATE approvals SET status = 'cancelled', decided_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  audit(db, user.id, "approval.cancel", "approval", id, { kind: a.kind });
  return { ok: true };
}
