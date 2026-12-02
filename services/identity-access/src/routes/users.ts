import type { FastifyInstance } from "fastify";
import {
  conflict,
  ctx,
  forbidden,
  invalidState,
  listQuerySchema,
  notFound,
  ownershipDenied,
  pageQuery,
  pageSchema,
  parseList,
  requireRole,
  unprocessable,
  Where,
  writeAudit,
  type Db,
  type Queryable,
  type Row,
} from "@insurance/platform";
import type { IdentityConfig } from "../config.ts";
import type { KeyStore } from "../domain/keys.ts";
import { hashPassword, passwordProblems, PASSWORD_POLICY } from "../domain/passwords.ts";
import { insertUser, publishIdentityChanged, recordSecurityEvent, toUserDto, userSchema, type IdentityChange } from "../domain/users.ts";

const email = { type: "string", format: "email", maxLength: 254 };
const displayName = { type: "string", minLength: 1, maxLength: 120 };
const password = { type: "string", minLength: PASSWORD_POLICY.minLength, maxLength: PASSWORD_POLICY.maxLength };
const idParam = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
};

function assertPassword(pw: string) {
  const problems = passwordProblems(pw);
  if (problems.length) throw unprocessable("Password does not meet the policy", problems.map((m) => ({ path: "/password", message: m })));
}

async function lockUser(q: Queryable, id: string): Promise<Row> {
  const { rows } = await q.query("SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
  if (!rows[0]) throw notFound("User");
  return rows[0];
}

export function registerUserRoutes(app: FastifyInstance, deps: { db: Db; config: IdentityConfig; keys: KeyStore }): void {
  const { db, config } = deps;

  /** Applies an admin mutation: bumps version, publishes IdentityChanged, audits — all in one transaction. */
  async function mutateUser(
    req: Parameters<typeof ctx>[0],
    id: string,
    action: string,
    change: IdentityChange,
    apply: (q: Queryable, current: Row) => Promise<void>,
    details: Record<string, unknown> = {},
  ) {
    const c = ctx(req);
    return db.tx(async (q) => {
      const current = await lockUser(q, id);
      await apply(q, current);
      const { rows } = await q.query("UPDATE users SET version = version + 1, updated_at = now() WHERE id = $1 RETURNING *", [id]);
      const row = rows[0]!;
      await publishIdentityChanged(q, row, change, c);
      await writeAudit(q, {
        actorId: c.actor.id,
        actorRole: c.actor.role,
        action,
        resourceType: "User",
        resourceId: id,
        outcome: "success",
        correlationId: c.correlationId,
        operationId: c.operationId,
        details,
      });
      return { ...toUserDto(row), operationId: c.operationId };
    });
  }

  // Public self-registration (US-C01). Always creates a client; gateway rate-limits this route.
  app.post(
    "/v1/registrations",
    {
      config: { public: true },
      schema: {
        tags: ["users"],
        summary: "Register as a client",
        security: [],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password", "displayName"],
          properties: { email, password, displayName },
        },
        response: { 201: userSchema },
      },
    },
    async (req, reply) => {
      const body = req.body as { email: string; password: string; displayName: string };
      assertPassword(body.password);
      const passwordHash = await hashPassword(body.password, config.scryptN);
      const operationId = req.operationId;
      try {
        const row = await db.tx(async (q) => {
          const row = await insertUser(q, { ...body, role: "client", passwordHash });
          const actor = { id: row.id, role: "client" as const };
          await publishIdentityChanged(q, row, "created", { actor, correlationId: req.id, operationId });
          await writeAudit(q, {
            actorId: row.id,
            actorRole: "client",
            action: "user.register",
            resourceType: "User",
            resourceId: row.id,
            outcome: "success",
            correlationId: req.id,
            operationId,
          });
          return row;
        });
        reply.status(201);
        return { ...toUserDto(row), operationId };
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw conflict("An account with this email already exists");
        throw err;
      }
    },
  );

  app.get("/v1/me", { schema: { tags: ["users"], summary: "Current user", response: { 200: userSchema } } }, async (req) => {
    const { principal } = ctx(req);
    const { rows } = await db.query("SELECT * FROM users WHERE id = $1", [principal.userId]);
    if (!rows[0]) throw notFound("User");
    return toUserDto(rows[0]);
  });

  app.get(
    "/v1/users",
    {
      schema: {
        tags: ["users"],
        summary: "List users (admin)",
        querystring: listQuerySchema({
          role: { enum: ["client", "agent", "admin"] },
          status: { enum: ["active", "suspended", "deactivated"] },
          assignedAgentId: { type: "string", format: "uuid" },
          q: { type: "string", maxLength: 100 },
        }),
        response: { 200: pageSchema(userSchema) },
      },
    },
    async (req) => {
      requireRole(req, "admin");
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where()
        .add("role = ?", qs.role)
        .add("status = ?", qs.status)
        .add("assigned_agent_id = ?", qs.assignedAgentId)
        .add("(email ILIKE ? OR display_name ILIKE ?)", ...(qs.q ? [`%${qs.q}%`, `%${qs.q}%`] : [undefined]));
      const list = parseList(qs, { email: "email", displayName: "display_name", createdAt: "created_at", role: "role" }, "createdAt:desc");
      return pageQuery(db, { from: "users", where, list, map: toUserDto });
    },
  );

  app.post(
    "/v1/users",
    {
      schema: {
        tags: ["users"],
        summary: "Create a user (admin)",
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password", "displayName", "role"],
          properties: { email, password, displayName, role: { enum: ["client", "agent", "admin"] } },
        },
        response: { 201: userSchema },
      },
    },
    async (req, reply) => {
      const c = ctx(req);
      requireRole(req, "admin");
      const body = req.body as { email: string; password: string; displayName: string; role: "client" | "agent" | "admin" };
      assertPassword(body.password);
      const passwordHash = await hashPassword(body.password, config.scryptN);
      try {
        const row = await db.tx(async (q) => {
          const row = await insertUser(q, { ...body, passwordHash });
          await publishIdentityChanged(q, row, "created", c);
          await writeAudit(q, {
            actorId: c.actor.id,
            actorRole: c.actor.role,
            action: "user.create",
            resourceType: "User",
            resourceId: row.id,
            outcome: "success",
            correlationId: c.correlationId,
            operationId: c.operationId,
            details: { role: body.role },
          });
          return row;
        });
        reply.status(201);
        return { ...toUserDto(row), operationId: c.operationId };
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw conflict("An account with this email already exists");
        throw err;
      }
    },
  );

  app.get("/v1/users/:id", { schema: { tags: ["users"], params: idParam, response: { 200: userSchema } } }, async (req) => {
    const { principal } = ctx(req);
    const { id } = req.params as { id: string };
    const { rows } = await db.query("SELECT * FROM users WHERE id = $1", [id]);
    const u = rows[0];
    const allowed =
      u && (principal.role === "admin" || principal.userId === id || (principal.role === "agent" && u.assigned_agent_id === principal.userId));
    if (!u) throw notFound("User");
    if (!allowed) throw ownershipDenied("User");
    return toUserDto(u);
  });

  app.patch(
    "/v1/users/:id/status",
    {
      schema: {
        tags: ["users"],
        summary: "Change account status (admin)",
        params: idParam,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["status", "reason"],
          properties: { status: { enum: ["active", "suspended", "deactivated"] }, reason: { type: "string", minLength: 3, maxLength: 500 } },
        },
        response: { 200: userSchema },
      },
    },
    async (req) => {
      const p = requireRole(req, "admin");
      const { id } = req.params as { id: string };
      const { status, reason } = req.body as { status: string; reason: string };
      if (id === p.userId) throw forbidden("Admins cannot change their own status");
      return mutateUser(
        req,
        id,
        "user.status.change",
        "status_changed",
        async (q, cur) => {
          if (cur.status === "deactivated") throw invalidState("Deactivated accounts cannot be reactivated");
          if (cur.status === status) throw invalidState(`Account is already ${status}`);
          await q.query("UPDATE users SET status = $2 WHERE id = $1", [id, status]);
          if (status !== "active") {
            await q.query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [id]);
          }
          await recordSecurityEvent(q, {
            type: "account_status_changed",
            userId: id,
            email: cur.email,
            correlationId: req.id,
            details: { from: cur.status, to: status, reason, by: p.userId },
          });
        },
        { status, reason },
      );
    },
  );

  app.patch(
    "/v1/users/:id/role",
    {
      schema: {
        tags: ["users"],
        summary: "Change role (admin)",
        params: idParam,
        body: { type: "object", additionalProperties: false, required: ["role"], properties: { role: { enum: ["client", "agent", "admin"] } } },
        response: { 200: userSchema },
      },
    },
    async (req) => {
      const p = requireRole(req, "admin");
      const { id } = req.params as { id: string };
      const { role } = req.body as { role: string };
      if (id === p.userId) throw forbidden("Admins cannot change their own role");
      return mutateUser(
        req,
        id,
        "user.role.change",
        "role_changed",
        async (q, cur) => {
          if (cur.role === role) throw invalidState(`User already has role ${role}`);
          if (cur.role === "agent") {
            const n = await q.query("SELECT count(*)::int AS n FROM users WHERE assigned_agent_id = $1", [id]);
            if (n.rows[0]!.n > 0) throw invalidState("Reassign this agent's clients before changing the role");
          }
          await q.query("UPDATE users SET role = $2, assigned_agent_id = NULL WHERE id = $1", [id, role]);
          await q.query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [id]);
          await recordSecurityEvent(q, { type: "role_changed", userId: id, correlationId: req.id, details: { from: cur.role, to: role, by: p.userId } });
        },
        { role },
      );
    },
  );

  app.put(
    "/v1/clients/:clientId/agent",
    {
      schema: {
        tags: ["assignments"],
        summary: "Assign or unassign a client's agent (admin)",
        params: { type: "object", required: ["clientId"], properties: { clientId: { type: "string", format: "uuid" } } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["agentId"],
          properties: { agentId: { type: ["string", "null"], format: "uuid" } },
        },
        response: { 200: userSchema },
      },
    },
    async (req) => {
      requireRole(req, "admin");
      const { clientId } = req.params as { clientId: string };
      const { agentId } = req.body as { agentId: string | null };
      return mutateUser(
        req,
        clientId,
        "assignment.change",
        "assignment_changed",
        async (q, cur) => {
          if (cur.role !== "client") throw unprocessable("Only clients can be assigned to an agent");
          if (agentId) {
            const a = (await q.query("SELECT role, status FROM users WHERE id = $1", [agentId])).rows[0];
            if (!a || a.role !== "agent" || a.status !== "active") throw unprocessable("agentId must reference an active agent");
          }
          if (cur.assigned_agent_id === agentId) throw invalidState("Client already has this assignment");
          await q.query("UPDATE users SET assigned_agent_id = $2 WHERE id = $1", [clientId, agentId]);
        },
        { agentId },
      );
    },
  );

  app.get(
    "/v1/agents/:agentId/clients",
    {
      schema: {
        tags: ["assignments"],
        summary: "Clients assigned to an agent (admin or that agent)",
        params: { type: "object", required: ["agentId"], properties: { agentId: { type: "string", format: "uuid" } } },
        querystring: listQuerySchema({ q: { type: "string", maxLength: 100 } }),
        response: { 200: pageSchema(userSchema) },
      },
    },
    async (req) => {
      const p = requireRole(req, "admin", "agent");
      const { agentId } = req.params as { agentId: string };
      if (p.role === "agent" && p.userId !== agentId) throw forbidden("Agents can only list their own clients");
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where()
        .add("assigned_agent_id = ?", agentId)
        .add("(email ILIKE ? OR display_name ILIKE ?)", ...(qs.q ? [`%${qs.q}%`, `%${qs.q}%`] : [undefined]));
      const list = parseList(qs, { displayName: "display_name", email: "email", createdAt: "created_at" }, "displayName:asc");
      return pageQuery(db, { from: "users", where, list, map: toUserDto });
    },
  );

  app.get(
    "/v1/security-events",
    {
      schema: {
        tags: ["security"],
        summary: "Security events (admin)",
        querystring: listQuerySchema({
          type: { type: "string", maxLength: 60 },
          userId: { type: "string", format: "uuid" },
          from: { type: "string", format: "date-time" },
        }),
      },
    },
    async (req) => {
      requireRole(req, "admin");
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where().add("type = ?", qs.type).add("user_id = ?", qs.userId).add("occurred_at >= ?", qs.from);
      const list = parseList(qs, { occurredAt: "occurred_at", type: "type" }, "occurredAt:desc");
      return pageQuery(db, {
        from: "security_events",
        where,
        list,
        map: (r) => ({
          id: r.id,
          occurredAt: r.occurred_at,
          type: r.type,
          userId: r.user_id,
          email: r.email,
          ip: r.ip,
          correlationId: r.correlation_id,
          details: r.details,
        }),
      });
    },
  );

  app.post("/v1/signing-keys/rotate", { schema: { tags: ["security"], summary: "Rotate the token signing key (admin)" } }, async (req) => {
    const c = ctx(req);
    requireRole(req, "admin");
    const kid = await deps.keys.rotate();
    await writeAudit(db, {
      actorId: c.actor.id,
      actorRole: c.actor.role,
      action: "signing_key.rotate",
      resourceType: "SigningKey",
      resourceId: kid,
      outcome: "success",
      correlationId: c.correlationId,
      operationId: c.operationId,
    });
    return { kid, operationId: c.operationId };
  });
}
