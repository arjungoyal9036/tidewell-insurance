import type { Queryable } from "./db.ts";
import type { EventEnvelope } from "./events.ts";
import { AppError } from "./errors.ts";

export type Role = "client" | "agent" | "admin";

export interface Principal {
  userId: string;
  role: Role;
  email?: string;
}

export interface IdentityChangedPayload {
  userId: string;
  email: string;
  displayName: string;
  role: Role;
  status: "active" | "suspended" | "deactivated";
  assignedAgentId: string | null;
  change: string;
}

/** Projects IdentityChanged into the local `principals` table; stale versions are ignored (AC-EVT-02). */
export async function applyIdentityChanged(q: Queryable, e: EventEnvelope<IdentityChangedPayload>): Promise<boolean> {
  const p = e.payload;
  const r = await q.query(
    `INSERT INTO principals (user_id, email, display_name, role, status, assigned_agent_id, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email, display_name = EXCLUDED.display_name,
       role = EXCLUDED.role, status = EXCLUDED.status, assigned_agent_id = EXCLUDED.assigned_agent_id,
       version = EXCLUDED.version
     WHERE principals.version < EXCLUDED.version
     RETURNING user_id`,
    [p.userId, p.email, p.displayName, p.role, p.status, p.assignedAgentId, e.aggregateVersion],
  );
  return r.rows.length > 0;
}

/** A 404 that is also recorded as a denied access attempt (AC-AUTH-02, AC-ADM-01). */
export function ownershipDenied(resource: string): AppError {
  const err = new AppError(404, "NOT_FOUND", `${resource} not found`);
  (err as AppError & { auditDenied?: boolean }).auditDenied = true;
  return err;
}

/** Throws (as 404) unless the principal may access data owned by clientId (AC-AUTH-02). */
export async function authorizeClientAccess(
  q: Queryable,
  principal: Principal,
  clientId: string,
  resource = "Resource",
): Promise<void> {
  if (await canAccessClient(q, principal, clientId)) return;
  throw ownershipDenied(resource);
}

export async function canAccessClient(q: Queryable, principal: Principal, clientId: string): Promise<boolean> {
  if (principal.role === "admin") return true;
  if (principal.role === "client") return principal.userId === clientId;
  const { rows } = await q.query<{ assigned_agent_id: string | null }>(
    "SELECT assigned_agent_id FROM principals WHERE user_id = $1",
    [clientId],
  );
  return rows[0]?.assigned_agent_id === principal.userId;
}

/**
 * Returns a SQL predicate restricting `column` (a client id column) to what the principal may see, pushing any
 * parameter into `params`. Admins get no restriction.
 */
export function clientScope(principal: Principal, column: string, params: unknown[]): string | null {
  if (principal.role === "admin") return null;
  params.push(principal.userId);
  const n = params.length;
  if (principal.role === "client") return `${column} = $${n}`;
  return `${column} IN (SELECT user_id FROM principals WHERE assigned_agent_id = $${n})`;
}
