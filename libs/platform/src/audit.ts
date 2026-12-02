import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Db, Queryable } from "./db.ts";
import { listQuerySchema, pageQuery, pageSchema, parseList, Where } from "./pagination.ts";
import { requireRole } from "./http.ts";

export interface AuditEntry {
  actorId: string;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome: "success" | "denied" | "failure";
  correlationId: string;
  operationId?: string | null;
  details?: Record<string, unknown>;
}

/** Appends to the immutable audit log (AC-ADM-01). Call inside the business transaction for success records. */
export async function writeAudit(q: Queryable, a: AuditEntry): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (id, actor_id, actor_role, action, resource_type, resource_id, outcome, correlation_id,
       operation_id, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      randomUUID(),
      a.actorId,
      a.actorRole,
      a.action,
      a.resourceType,
      a.resourceId ?? null,
      a.outcome,
      a.correlationId,
      a.operationId ?? null,
      JSON.stringify(a.details ?? {}),
    ],
  );
}

export const auditItemSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    service: { type: "string" },
    occurredAt: { type: "string" },
    actorId: { type: "string" },
    actorRole: { type: "string" },
    action: { type: "string" },
    resourceType: { type: "string" },
    resourceId: { type: ["string", "null"] },
    outcome: { type: "string" },
    correlationId: { type: "string" },
    operationId: { type: ["string", "null"] },
    details: { type: "object", additionalProperties: true },
  },
};

/** GET /v1/audit-logs — admin only (AC-ADM-02). */
export function registerAuditRoutes(app: FastifyInstance, db: Db, service: string): void {
  app.get(
    "/v1/audit-logs",
    {
      schema: {
        tags: ["audit"],
        summary: "List audit records (admin)",
        querystring: listQuerySchema({
          actorId: { type: "string", maxLength: 64 },
          action: { type: "string", maxLength: 120 },
          outcome: { enum: ["success", "denied", "failure"] },
          resourceType: { type: "string", maxLength: 60 },
          resourceId: { type: "string", maxLength: 64 },
          from: { type: "string", format: "date-time" },
          to: { type: "string", format: "date-time" },
        }),
        response: { 200: pageSchema(auditItemSchema) },
      },
    },
    async (req) => {
      requireRole(req, "admin");
      const qs = req.query as Record<string, string | number | undefined>;
      const list = parseList(qs, { occurredAt: "occurred_at", action: "action" }, "occurredAt:desc");
      const where = new Where()
        .add("actor_id = ?", qs.actorId)
        .add("action = ?", qs.action)
        .add("outcome = ?", qs.outcome)
        .add("resource_type = ?", qs.resourceType)
        .add("resource_id = ?", qs.resourceId)
        .add("occurred_at >= ?", qs.from)
        .add("occurred_at <= ?", qs.to);
      return pageQuery(db, {
        from: "audit_log",
        where,
        list,
        map: (r) => ({
          id: r.id,
          service,
          occurredAt: r.occurred_at,
          actorId: r.actor_id,
          actorRole: r.actor_role,
          action: r.action,
          resourceType: r.resource_type,
          resourceId: r.resource_id,
          outcome: r.outcome,
          correlationId: r.correlation_id,
          operationId: r.operation_id,
          details: r.details,
        }),
      });
    },
  );
}
