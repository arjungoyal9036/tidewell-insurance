import { randomUUID } from "node:crypto";
import { enqueueEvent, type Actor, type Queryable, type Row, type Role } from "@insurance/platform";

export type AccountStatus = "active" | "suspended" | "deactivated";

export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  status: AccountStatus;
  assignedAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export const toUserDto = (r: Row): UserDto => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
  role: r.role,
  status: r.status,
  assignedAgentId: r.assigned_agent_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  version: r.version,
});

export const userSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    email: { type: "string" },
    displayName: { type: "string" },
    role: { enum: ["client", "agent", "admin"] },
    status: { enum: ["active", "suspended", "deactivated"] },
    assignedAgentId: { type: ["string", "null"] },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    version: { type: "integer" },
    operationId: { type: "string" },
  },
};

export type IdentityChange = "created" | "updated" | "status_changed" | "role_changed" | "assignment_changed";

/** Every user mutation goes through here: it bumps nothing itself, but publishes the full snapshot at row.version. */
export async function publishIdentityChanged(
  q: Queryable,
  row: Row,
  change: IdentityChange,
  ctx: { actor: Actor; correlationId: string; operationId?: string },
): Promise<void> {
  await enqueueEvent(q, "identity-access", {
    eventType: "IdentityChanged",
    aggregateType: "User",
    aggregateId: row.id,
    aggregateVersion: row.version,
    actor: ctx.actor,
    correlationId: ctx.correlationId,
    ...(ctx.operationId ? { causationId: ctx.operationId } : {}),
    payload: {
      userId: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      assignedAgentId: row.assigned_agent_id,
      change,
    },
  });
}

export async function insertUser(
  q: Queryable,
  u: { id?: string; email: string; displayName: string; role: Role; passwordHash: string; assignedAgentId?: string | null },
): Promise<Row> {
  const { rows } = await q.query(
    `INSERT INTO users (id, email, display_name, role, password_hash, assigned_agent_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [u.id ?? randomUUID(), u.email.trim().toLowerCase(), u.displayName.trim(), u.role, u.passwordHash, u.assignedAgentId ?? null],
  );
  return rows[0]!;
}

export async function recordSecurityEvent(
  q: Queryable,
  e: { type: string; userId?: string | null; email?: string | null; ip?: string; correlationId?: string; details?: object },
): Promise<void> {
  await q.query(
    `INSERT INTO security_events (id, type, user_id, email, ip, correlation_id, details) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [randomUUID(), e.type, e.userId ?? null, e.email ?? null, e.ip ?? null, e.correlationId ?? null, JSON.stringify(e.details ?? {})],
  );
}
