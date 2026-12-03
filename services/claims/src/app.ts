import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyRequest } from "fastify";
import {
  AppError,
  ServiceRuntime,
  applyIdentityChanged,
  canAccessClient,
  clientScope,
  ctx,
  enqueueEvent,
  invalidState,
  invalidTransition,
  listQuerySchema,
  loadMigrations,
  notFound,
  ownershipDenied,
  pageQuery,
  parseList,
  requireRole,
  unprocessable,
  Where,
  writeAudit,
  type Db,
  type EventBus,
  type Logger,
  type Queryable,
  type RequestContext,
  type Row,
  type TokenVerifier,
} from "@insurance/platform";
import { CLAIM_TYPES, claimsAIFromEnv, type ClaimDraft, type ClaimsAI } from "./assistant.ts";
import { queueTriage, runAutoTriage, wakeTriageForDocument } from "./auto-triage.ts";
import { buildReviewInput } from "./review-input.ts";
import { sanitizeReview, storeReview } from "./review.ts";
import { applyProductUpdated, retrieveWording } from "./wording.ts";

const vocab = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/vocabulary.json", import.meta.url)), "utf8"));
const TRANSITIONS: Record<string, string[]> = vocab.claimTransitions;
const idParam = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };
const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

const toClaim = (r: Row) => ({
  id: r.id,
  claimNumber: r.claim_number,
  policyId: r.policy_id,
  clientId: r.client_id,
  type: r.type,
  incidentDate: r.incident_date,
  description: r.description,
  amountClaimed: r.amount_claimed,
  approvedAmount: r.approved_amount,
  currency: r.currency,
  documentIds: json(r.document_ids),
  status: r.status,
  assessorId: r.assessor_id,
  payoutReference: r.payout_reference,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface Deps {
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  logger?: Logger;
  /** Claims AI agent; defaults to CLAIMS_AI_MODE selection (Claude, Azure OpenAI, or the offline rule engine). */
  ai?: ClaimsAI;
  /** AC-CLM-05: largest claim (paise) that may be approved automatically; 0 (default) turns it off. */
  autoApproveMaxPaise?: number;
}

export async function buildClaimsService(deps: Deps): Promise<ServiceRuntime> {
  const { db } = deps;
  const autoApproveMax = deps.autoApproveMaxPaise ?? 0;
  const rt = new ServiceRuntime({
    service: "claims",
    description: "Claim intake, evidence references, assessor assignment, decisions and lifecycle",
    ...deps,
    migrations: loadMigrations(fileURLToPath(new URL("../migrations", import.meta.url))),
  });
  await rt.init();

  // ------------------------------------------------------------- projections
  rt.on("IdentityChanged", async (e, q) => {
    await applyIdentityChanged(q, e);
  });
  // Version-guarded upserts: a late PolicyActivated can never resurrect a cancelled policy.
  // Product and coverages (only on PolicyActivated) scope the policy-wording retrieval (AC-AI-05).
  const upsertPolicy = (q: Queryable, e: { aggregateVersion: number; payload: Row }, status: string) =>
    q.query(
      `INSERT INTO policies (id, policy_number, client_id, sum_insured, currency, start_date, end_date, status, version, product_id, product_name, coverage_codes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, version = EXCLUDED.version,
         sum_insured = CASE WHEN EXCLUDED.sum_insured > 0 THEN EXCLUDED.sum_insured ELSE policies.sum_insured END,
         start_date = COALESCE(EXCLUDED.start_date, policies.start_date), end_date = COALESCE(EXCLUDED.end_date, policies.end_date),
         product_id = COALESCE(EXCLUDED.product_id, policies.product_id), product_name = COALESCE(EXCLUDED.product_name, policies.product_name),
         coverage_codes = CASE WHEN jsonb_array_length(EXCLUDED.coverage_codes) > 0 THEN EXCLUDED.coverage_codes ELSE policies.coverage_codes END
       WHERE policies.version < EXCLUDED.version`,
      [
        e.payload.policyId,
        e.payload.policyNumber,
        e.payload.clientId,
        e.payload.sumInsured ?? 0,
        e.payload.currency ?? "INR",
        e.payload.startDate ?? null,
        e.payload.endDate ?? null,
        status,
        e.aggregateVersion,
        e.payload.productId ?? null,
        e.payload.productName ?? null,
        JSON.stringify(((e.payload.coverages ?? []) as { code: string }[]).map((c) => c.code)),
      ],
    );
  rt.on("ProductUpdated", (e, q) => applyProductUpdated(q, e));
  // AC-AI-09: minimal claimant profile (name, date of birth, city) for the review; version-guarded.
  rt.on("CustomerUpdated", async (e, q) => {
    const p = e.payload as { customerId: string; fullName: string; profileComplete: boolean; dateOfBirth?: string | null; city?: string | null };
    await q.query(
      `INSERT INTO client_profiles (client_id, full_name, date_of_birth, city, profile_complete, version) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (client_id) DO UPDATE SET full_name = EXCLUDED.full_name, date_of_birth = EXCLUDED.date_of_birth, city = EXCLUDED.city,
         profile_complete = EXCLUDED.profile_complete, version = EXCLUDED.version
       WHERE client_profiles.version < EXCLUDED.version`,
      [p.customerId, p.fullName, p.dateOfBirth ?? null, p.city ?? null, p.profileComplete, e.aggregateVersion],
    );
  });
  // AC-AI-09: what the document analyser found; the newest analysis wins. Wakes any automatic triage waiting on it.
  rt.on("DocumentAnalyzed", async (e, q) => {
    const p = e.payload as { documentId: string; clientId: string; status: string; reason: string | null; analysis: object | null; source: string | null; model: string | null; analysedAt: string };
    await q.query(
      `INSERT INTO document_findings (document_id, client_id, status, reason, analysis, source, model, analysed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (document_id) DO UPDATE SET client_id = EXCLUDED.client_id, status = EXCLUDED.status, reason = EXCLUDED.reason, analysis = EXCLUDED.analysis,
         source = EXCLUDED.source, model = EXCLUDED.model, analysed_at = EXCLUDED.analysed_at
       WHERE document_findings.analysed_at < EXCLUDED.analysed_at`,
      [p.documentId, p.clientId, p.status, p.reason, p.analysis ? JSON.stringify(p.analysis) : null, p.source, p.model, p.analysedAt],
    );
    await wakeTriageForDocument(q, p.clientId, p.documentId);
  });
  rt.on("PolicyActivated", (e, q) => upsertPolicy(q, e, "active").then(() => undefined));
  rt.on("PolicyCancelled", (e, q) => upsertPolicy(q, e, "cancelled").then(() => undefined));
  rt.on("PolicyExpired", (e, q) => upsertPolicy(q, e, "expired").then(() => undefined));

  // ------------------------------------------------------------- helpers
  async function loadClaim(q: Queryable, req: FastifyRequest, lock = false): Promise<Row> {
    const { principal } = ctx(req);
    const { rows } = await q.query(`SELECT * FROM claims WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [(req.params as { id: string }).id]);
    if (!rows[0]) throw notFound("Claim");
    if (!(await canAccessClient(q, principal, rows[0].client_id))) throw ownershipDenied("Claim");
    return rows[0];
  }

  const history = (q: Queryable, claimId: string, c: RequestContext, h: { kind: string; from?: string; to?: string; text?: string | null }) =>
    q.query("INSERT INTO claim_history (claim_id, kind, from_status, to_status, text, actor_id, actor_role) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
      claimId,
      h.kind,
      h.from ?? null,
      h.to ?? null,
      h.text ?? null,
      c.actor.id,
      c.actor.role,
    ]);

  const emit = (q: Queryable, claim: Row, type: string, c: RequestContext, payload: object) =>
    enqueueEvent(q, "claims", {
      eventType: type,
      aggregateType: "Claim",
      aggregateId: claim.id,
      aggregateVersion: claim.version,
      actor: c.actor,
      correlationId: c.correlationId,
      causationId: c.operationId,
      payload: { claimId: claim.id, claimNumber: claim.claim_number, policyId: claim.policy_id, clientId: claim.client_id, ...payload },
    });

  const audit = (q: Queryable, c: RequestContext, action: string, id: string, details: Record<string, unknown> = {}) =>
    writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action, resourceType: "Claim", resourceId: id, outcome: "success", correlationId: c.correlationId, operationId: c.operationId, details });

  const claimFields = {
    description: { type: "string", minLength: 10, maxLength: 4000 },
    amountClaimed: { type: "integer", minimum: 1 },
    documentIds: { type: "array", maxItems: 20, uniqueItems: true, items: { type: "string", format: "uuid" }, default: [] },
  };

  // ------------------------------------------------------------- routes
  const app = rt.app;

  app.post(
    "/v1/claims",
    {
      schema: {
        tags: ["claims"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["policyId", "type", "incidentDate", "description", "amountClaimed"],
          properties: { policyId: { type: "string", format: "uuid" }, type: { enum: ["damage", "theft", "liability", "medical", "other"] }, incidentDate: { type: "string", format: "date" }, ...claimFields },
        },
      },
    },
    async (req, reply) => {
      const c = ctx(req);
      requireRole(req, "client", "agent");
      const b = req.body as { policyId: string; type: string; incidentDate: string; description: string; amountClaimed: number; documentIds: string[] };
      const claim = await db.tx(async (q) => {
        const policy = (await q.query("SELECT * FROM policies WHERE id = $1", [b.policyId])).rows[0];
        if (!policy || !(await canAccessClient(q, c.principal, policy.client_id))) throw ownershipDenied("Policy");
        // AC-CLM-02
        if (policy.status !== "active") throw unprocessable("Claims can only be filed against an active policy", [{ path: "/policyId", message: `policy is ${policy.status}` }]);
        if (b.amountClaimed > policy.sum_insured) throw unprocessable("Amount exceeds the sum insured", [{ path: "/amountClaimed", message: `max ${policy.sum_insured}` }]);
        const today = new Date().toISOString().slice(0, 10);
        if (b.incidentDate > today || b.incidentDate < policy.start_date || b.incidentDate > policy.end_date) {
          throw unprocessable("Incident date must be within the policy period and not in the future", [{ path: "/incidentDate", message: "out of range" }]);
        }
        const seq = (await q.query<{ n: number }>("SELECT nextval('claim_number_seq')::int AS n")).rows[0]!.n;
        const { rows } = await q.query(
          `INSERT INTO claims (id, claim_number, policy_id, client_id, type, incident_date, description, amount_claimed, currency, document_ids, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'submitted') RETURNING *`,
          [randomUUID(), `CLM-${today.slice(0, 4)}-${String(seq).padStart(6, "0")}`, policy.id, policy.client_id, b.type, b.incidentDate, b.description, b.amountClaimed, policy.currency, JSON.stringify(b.documentIds)],
        );
        const claim = rows[0]!;
        await history(q, claim.id, c, { kind: "status", to: "submitted" });
        await emit(q, claim, "ClaimSubmitted", c, { amountClaimed: claim.amount_claimed, currency: claim.currency, type: claim.type });
        if (autoApproveMax > 0 && claim.amount_claimed <= autoApproveMax) await queueTriage(q, claim.id); // AC-CLM-05
        return claim;
      });
      reply.status(201);
      return { ...toClaim(claim), operationId: c.operationId };
    },
  );

  app.get(
    "/v1/claims",
    {
      schema: {
        tags: ["claims"],
        querystring: listQuerySchema({
          status: { enum: vocab.claimStatuses },
          policyId: { type: "string", format: "uuid" },
          clientId: { type: "string", format: "uuid" },
          assessorId: { type: "string", format: "uuid" },
        }),
      },
    },
    async (req) => {
      const { principal } = ctx(req);
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where()
        .addRaw((p) => clientScope(principal, "client_id", p))
        .add("status = ?", qs.status)
        .add("policy_id = ?", qs.policyId)
        .add("client_id = ?", qs.clientId)
        .add("assessor_id = ?", qs.assessorId);
      return pageQuery(db, { from: "claims", where, list: parseList(qs, { createdAt: "created_at", amountClaimed: "amount_claimed", status: "status" }, "createdAt:desc"), map: toClaim });
    },
  );

  app.get("/v1/claims/:id", { schema: { tags: ["claims"], params: idParam } }, async (req) => {
    const claim = await loadClaim(db, req);
    const h = await db.query("SELECT * FROM claim_history WHERE claim_id = $1 ORDER BY id", [claim.id]);
    return {
      ...toClaim(claim),
      history: h.rows.map((r) => ({ kind: r.kind, from: r.from_status, to: r.to_status, text: r.text, actorId: r.actor_id, actorRole: r.actor_role, at: r.at })),
    };
  });

  // AC-CLM-03: claimant edits only while submitted.
  app.patch(
    "/v1/claims/:id",
    { schema: { tags: ["claims"], params: idParam, body: { type: "object", additionalProperties: false, minProperties: 1, properties: claimFields } } },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "client", "agent");
      const b = req.body as { description?: string; amountClaimed?: number; documentIds?: string[] };
      return db.tx(async (q) => {
        const claim = await loadClaim(q, req, true);
        if (claim.status !== "submitted") throw invalidState("Claims can only be edited while submitted");
        if (b.amountClaimed !== undefined) {
          const p = (await q.query("SELECT sum_insured FROM policies WHERE id = $1", [claim.policy_id])).rows[0]!;
          if (b.amountClaimed > p.sum_insured) throw unprocessable("Amount exceeds the sum insured");
        }
        const { rows } = await q.query(
          `UPDATE claims SET description = COALESCE($2, description), amount_claimed = COALESCE($3, amount_claimed),
             document_ids = COALESCE($4, document_ids), version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
          [claim.id, b.description ?? null, b.amountClaimed ?? null, b.documentIds ? JSON.stringify(b.documentIds) : null],
        );
        await history(q, claim.id, c, { kind: "updated" });
        // AC-CLM-05: an edited claim is triaged afresh (or dropped from triage if it is now over the limit).
        if (autoApproveMax > 0 && rows[0]!.amount_claimed <= autoApproveMax) await queueTriage(q, claim.id);
        else await q.query("UPDATE claim_auto_triage SET done = true, outcome = $2 WHERE claim_id = $1 AND NOT done", [claim.id, JSON.stringify({ approved: false, reasons: ["Edited above the automatic-approval limit"] })]);
        return { ...toClaim(rows[0]!), operationId: c.operationId };
      });
    },
  );

  // AC-CLM-04: notes from agents/admins, visible to the client.
  app.post(
    "/v1/claims/:id/notes",
    { schema: { tags: ["claims"], params: idParam, body: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 2000 } } } } },
    async (req, reply) => {
      const c = ctx(req);
      requireRole(req, "agent", "admin");
      await db.tx(async (q) => {
        const claim = await loadClaim(q, req);
        await history(q, claim.id, c, { kind: "note", text: (req.body as { text: string }).text });
      });
      reply.status(201);
      return { operationId: c.operationId };
    },
  );

  app.post(
    "/v1/claims/:id/assign",
    { schema: { tags: ["claims"], params: idParam, body: { type: "object", additionalProperties: false, required: ["assessorId"], properties: { assessorId: { type: "string", format: "uuid" } } } } },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "admin");
      const { assessorId } = req.body as { assessorId: string };
      return db.tx(async (q) => {
        const a = (await q.query("SELECT role, status FROM principals WHERE user_id = $1", [assessorId])).rows[0];
        if (!a || a.role !== "admin" || a.status !== "active") throw unprocessable("Assessor must be an active admin");
        const claim = await loadClaim(q, req, true);
        const { rows } = await q.query("UPDATE claims SET assessor_id = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING *", [claim.id, assessorId]);
        await history(q, claim.id, c, { kind: "assigned", text: assessorId });
        await audit(q, c, "claim.assign", claim.id, { assessorId });
        return { ...toClaim(rows[0]!), operationId: c.operationId };
      });
    },
  );

  // AC-CLM-01: admin-only decisions following the claim state machine.
  app.post(
    "/v1/claims/:id/transitions",
    {
      schema: {
        tags: ["claims"],
        params: idParam,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["to"],
          properties: {
            to: { enum: ["under_review", "approved", "rejected", "paid"] },
            reason: { type: "string", minLength: 3, maxLength: 1000 },
            approvedAmount: { type: "integer", minimum: 1 },
            payoutReference: { type: "string", minLength: 3, maxLength: 120 },
          },
        },
      },
    },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "admin");
      const b = req.body as { to: string; reason?: string; approvedAmount?: number; payoutReference?: string };
      return db.tx(async (q) => {
        const claim = await loadClaim(q, req, true);
        if (!TRANSITIONS[claim.status]?.includes(b.to)) throw invalidTransition("Claim", claim.status, b.to);
        if (b.to === "approved" && (!b.approvedAmount || b.approvedAmount > claim.amount_claimed))
          throw unprocessable("approvedAmount is required and must not exceed amountClaimed", [{ path: "/approvedAmount", message: "invalid" }]);
        if (b.to === "rejected" && !b.reason) throw unprocessable("reason is required to reject", [{ path: "/reason", message: "required" }]);
        // AC-CLM-01: reopening an approved, unpaid claim (e.g. a wrong automatic approval) needs a reason.
        const reopening = claim.status === "approved" && b.to === "under_review";
        if (reopening && !b.reason) throw unprocessable("reason is required to reopen an approved claim", [{ path: "/reason", message: "required" }]);
        if (b.to === "paid" && !b.payoutReference) throw unprocessable("payoutReference is required", [{ path: "/payoutReference", message: "required" }]);
        const { rows } = await q.query(
          `UPDATE claims SET status = $2, approved_amount = CASE WHEN $5 THEN NULL ELSE COALESCE($3, approved_amount) END,
             payout_reference = COALESCE($4, payout_reference), version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
          [claim.id, b.to, b.approvedAmount ?? null, b.payoutReference ?? null, reopening],
        );
        const updated = rows[0]!;
        await history(q, claim.id, c, { kind: "status", from: claim.status, to: b.to, text: b.reason ?? null });
        await emit(q, updated, "ClaimStatusChanged", c, { from: claim.status, to: b.to, reason: b.reason ?? null, approvedAmount: updated.approved_amount });
        if (b.to === "paid") {
          await emit(q, updated, "ClaimPaid", c, { paidAmount: updated.approved_amount, currency: updated.currency, payoutReference: updated.payout_reference });
        }
        await audit(q, c, reopening ? "claim.reopened" : `claim.${b.to}`, claim.id, { from: claim.status });
        return { ...toClaim(updated), operationId: c.operationId };
      });
    },
  );

  // ------------------------------------------------------------- AI claims agent (advisory only)
  const ai = deps.ai ?? claimsAIFromEnv(rt.log);
  rt.addWorker("auto-triage", () => runAutoTriage(db, ai, rt.log, autoApproveMax), 5000);
  const aiCalls = new Map<string, number[]>();
  /** Per-user cap on AI calls (cost and abuse control): 20 per minute. */
  function aiRateLimit(userId: string) {
    const now = Date.now();
    const recent = (aiCalls.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 20) throw new AppError(429, "RATE_LIMITED", "Too many assistant requests; please wait a minute");
    recent.push(now);
    aiCalls.set(userId, recent);
  }

  app.post(
    "/v1/claims/assistant",
    {
      schema: {
        tags: ["claims-ai"],
        summary: "Chat with the claims assistant (prepares claim drafts, explains claim status)",
        body: {
          type: "object",
          additionalProperties: false,
          required: ["messages"],
          properties: {
            clientId: { type: "string", format: "uuid" },
            messages: {
              type: "array",
              minItems: 1,
              maxItems: 30,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["role", "content"],
                properties: { role: { enum: ["user", "assistant"] }, content: { type: "string", minLength: 1, maxLength: 4000 } },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "client", "agent");
      const b = req.body as { clientId?: string; messages: { role: "user" | "assistant"; content: string }[] };
      if (b.messages[0]!.role !== "user" || b.messages.at(-1)!.role !== "user") throw unprocessable("Conversation must start and end with a user message");
      const clientId = b.clientId ?? (c.principal.role === "client" ? c.principal.userId : undefined);
      if (!clientId) throw unprocessable("clientId is required", [{ path: "/clientId", message: "required for agents" }]);
      if (!(await canAccessClient(db, c.principal, clientId))) throw ownershipDenied("Client");
      aiRateLimit(c.principal.userId);

      const policyRows = (await db.query("SELECT * FROM policies WHERE client_id = $1 ORDER BY start_date DESC NULLS LAST", [clientId])).rows;
      const policies = policyRows.map((p) => ({
        policyId: p.id as string,
        policyNumber: p.policy_number as string,
        sumInsured: p.sum_insured as number,
        currency: p.currency as string,
        startDate: p.start_date as string | null,
        endDate: p.end_date as string | null,
        status: p.status as string,
      }));
      const claims = (
        await db.query(
          "SELECT c.*, p.policy_number FROM claims c JOIN policies p ON p.id = c.policy_id WHERE c.client_id = $1 ORDER BY c.created_at DESC LIMIT 20",
          [clientId],
        )
      ).rows.map((r) => ({
        claimNumber: r.claim_number as string,
        policyNumber: r.policy_number as string,
        type: r.type as string,
        status: r.status as string,
        amountClaimed: r.amount_claimed as number,
        approvedAmount: r.approved_amount as number | null,
        incidentDate: r.incident_date as string,
        createdAt: r.created_at as string,
      }));
      // RAG (AC-AI-05): retrieve wording only for products this client holds, using the latest user turns as the query.
      const wording = await retrieveWording(
        db,
        policyRows.map((p) => ({ productId: p.product_id as string | null, coverageCodes: json(p.coverage_codes) as string[] })),
        b.messages.filter((m) => m.role === "user").slice(-2).map((m) => m.content).join("\n"),
      );
      const result = await ai.chat({ messages: b.messages, policies, claims, wording, today: new Date().toISOString().slice(0, 10) });
      // Citations must point at clauses we actually retrieved for this client; anything else is dropped.
      const byId = new Map(wording.map((w) => [w.clauseId, w]));
      const citations = [...new Set(Array.isArray(result.citations) ? result.citations : [])].filter((id) => typeof id === "string" && byId.has(id)).slice(0, 5).map((id) => byId.get(id)!);

      // Never trust model output blindly: keep only draft fields that are valid for this client.
      let draft: ClaimDraft | null = null;
      if (result.draft) {
        const d = result.draft;
        const policy = policies.find((p) => p.policyId === d.policyId && p.status === "active");
        draft = {
          policyId: policy ? policy.policyId : null,
          type: d.type && CLAIM_TYPES.includes(d.type) ? d.type : null,
          incidentDate: d.incidentDate && /^\d{4}-\d{2}-\d{2}$/.test(d.incidentDate) ? d.incidentDate : null,
          description: d.description ? d.description.slice(0, 4000) : null,
          amountClaimed: Number.isInteger(d.amountClaimed) && (d.amountClaimed ?? 0) > 0 ? d.amountClaimed : null,
        };
      }
      return { reply: result.reply.slice(0, 4000), draft, citations, source: result.source, operationId: c.operationId };
    },
  );

  // Reviews stored before AC-AI-06 have no citations.
  // Reviews stored before AC-AI-09 have no evidence or autoApproval.
  const toReview = (r: Row) => ({
    citations: [],
    evidence: null,
    autoApproval: null,
    ...(json(r.review) as object),
    source: r.source,
    model: r.model,
    trigger: r.trigger,
    requestedBy: r.requested_by,
    createdAt: r.created_at,
  });

  app.post("/v1/claims/:id/ai-review", { schema: { tags: ["claims-ai"], summary: "Run an advisory AI triage of a claim (admin)", params: idParam } }, async (req, reply) => {
    const c = ctx(req);
    requireRole(req, "admin");
    aiRateLimit(c.principal.userId);
    const claim = await loadClaim(db, req);
    const input = await buildReviewInput(db, claim);
    const reviewed = sanitizeReview(await ai.review(input), input);
    const saved = await db.tx(async (q) => {
      const row = await storeReview(q, claim.id, reviewed, input, "manual", c.principal.userId);
      await audit(q, c, "claim.ai_review", claim.id, { source: reviewed.source, recommendation: reviewed.review.recommendation, citations: reviewed.citations.map((w) => w.clauseId) });
      return row;
    });
    reply.status(201);
    return { ...toReview(saved), operationId: c.operationId };
  });

  app.get("/v1/claims/:id/ai-review", { schema: { tags: ["claims-ai"], summary: "Latest AI triage of a claim (admin)", params: idParam } }, async (req) => {
    requireRole(req, "admin");
    const claim = await loadClaim(db, req);
    const { rows } = await db.query("SELECT * FROM claim_ai_reviews WHERE claim_id = $1 ORDER BY created_at DESC LIMIT 1", [claim.id]);
    if (!rows[0]) throw notFound("AI review");
    return toReview(rows[0]);
  });

  return rt;
}
