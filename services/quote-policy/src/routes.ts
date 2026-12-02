import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AppError,
  authorizeClientAccess,
  clientScope,
  ctx,
  enqueueEvent,
  forbidden,
  invalidState,
  listQuerySchema,
  notFound,
  ownershipDenied,
  canAccessClient,
  pageQuery,
  parseList,
  requireRole,
  unprocessable,
  Where,
  writeAudit,
  type Db,
  type Queryable,
  type Row,
} from "@insurance/platform";
import { calculatePremium, quoteProblems, type ProductSnapshot, type QuoteInputs } from "./premium.ts";
import { evaluateUnderwriting, toPolicy, transitionPolicy, type UnderwritingRules } from "./policies.ts";

const QUOTE_TTL_DAYS = 30;
const idParam = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };
const reasonBody = { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 3, maxLength: 1000 } } };
const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

const toQuote = (r: Row) => ({
  id: r.id,
  clientId: r.client_id,
  productId: r.product_id,
  productName: r.product_name,
  pricingVersion: r.pricing_version,
  inputs: json(r.inputs),
  breakdown: json(r.breakdown),
  totalPremium: r.total_premium,
  currency: r.currency,
  calculationHash: r.calculation_hash,
  status: r.status === "open" && Date.parse(r.expires_at) < Date.now() ? "expired" : r.status,
  policyId: r.policy_id,
  expiresAt: r.expires_at,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

export function registerRoutes(app: FastifyInstance, db: Db): void {
  /** Loads a client-owned row; missing and not-allowed both surface as 404 (AC-AUTH-02). */
  async function loadOwned(q: Queryable, req: FastifyRequest, table: "quotes" | "policies", label: string, lock = false): Promise<Row> {
    const { principal } = ctx(req);
    const { rows } = await q.query(`SELECT * FROM ${table} WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [(req.params as { id: string }).id]);
    if (!rows[0]) throw notFound(label);
    if (!(await canAccessClient(q, principal, rows[0].client_id))) throw ownershipDenied(label);
    return rows[0];
  }

  // ------------------------------------------------------------- public estimate
  // Anonymous price estimate for the marketing site: same pure calculator as real quotes, nothing is stored.
  app.post(
    "/v1/public/quote-estimates",
    {
      config: { public: true },
      schema: {
        tags: ["quotes"],
        summary: "Instant premium estimate (public, not stored)",
        security: [],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["productId", "coverageCodes", "sumInsured", "termMonths", "age"],
          properties: {
            productId: { type: "string", format: "uuid" },
            coverageCodes: { type: "array", maxItems: 30, uniqueItems: true, items: { type: "string", maxLength: 40 } },
            sumInsured: { type: "integer", minimum: 1 },
            termMonths: { type: "integer", minimum: 1, maximum: 600 },
            age: { type: "integer", minimum: 0, maximum: 120 },
            risk: { type: "object", maxProperties: 20, additionalProperties: { type: "string", maxLength: 40 }, default: {} },
          },
        },
      },
    },
    async (req) => {
      const b = req.body as QuoteInputs & { productId: string };
      const { rows } = await db.query("SELECT snapshot FROM products WHERE id = $1", [b.productId]);
      if (!rows[0]) throw unprocessable("Unknown product", [{ path: "/productId", message: "not found" }]);
      const product = json(rows[0].snapshot) as ProductSnapshot;
      const inputs: QuoteInputs = { coverageCodes: [...b.coverageCodes].sort(), sumInsured: b.sumInsured, termMonths: b.termMonths, age: b.age, risk: b.risk ?? {} };
      const problems = quoteProblems(product, inputs);
      if (problems.length) throw unprocessable("Estimate request is invalid for this product", problems);
      const calc = calculatePremium(product, inputs);
      return {
        productId: product.productId,
        currency: product.currency,
        totalPremium: calc.totalPremium,
        annualPremium: calc.annualPremium,
        monthlyEquivalent: Math.round(calc.totalPremium / inputs.termMonths),
        breakdown: calc.breakdown,
      };
    },
  );

  // ------------------------------------------------------------------ quotes
  app.post(
    "/v1/quotes",
    {
      schema: {
        tags: ["quotes"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["productId", "coverageCodes", "sumInsured", "termMonths", "age"],
          properties: {
            clientId: { type: "string", format: "uuid" },
            productId: { type: "string", format: "uuid" },
            coverageCodes: { type: "array", maxItems: 30, uniqueItems: true, items: { type: "string", maxLength: 40 } },
            sumInsured: { type: "integer", minimum: 1 },
            termMonths: { type: "integer", minimum: 1, maximum: 600 },
            age: { type: "integer", minimum: 0, maximum: 120 },
            risk: { type: "object", maxProperties: 20, additionalProperties: { type: "string", maxLength: 40 }, default: {} },
          },
        },
      },
    },
    async (req, reply) => {
      const c = ctx(req);
      requireRole(req, "client", "agent", "admin");
      const b = req.body as QuoteInputs & { clientId?: string; productId: string };
      const clientId = b.clientId ?? (c.principal.role === "client" ? c.principal.userId : undefined);
      if (!clientId) throw unprocessable("clientId is required", [{ path: "/clientId", message: "required for agents and admins" }]);
      await authorizeClientAccess(db, c.principal, clientId, "Client");

      const { rows } = await db.query("SELECT snapshot FROM products WHERE id = $1", [b.productId]);
      if (!rows[0]) throw unprocessable("Unknown product", [{ path: "/productId", message: "not found" }]);
      const product = json(rows[0].snapshot) as ProductSnapshot;
      const inputs: QuoteInputs = { coverageCodes: [...b.coverageCodes].sort(), sumInsured: b.sumInsured, termMonths: b.termMonths, age: b.age, risk: b.risk ?? {} };
      const problems = quoteProblems(product, inputs);
      if (problems.length) throw unprocessable("Quote request is invalid for this product", problems);
      const calc = calculatePremium(product, inputs);

      const quote = await db.tx(async (q) => {
        const { rows } = await q.query(
          `INSERT INTO quotes (id, client_id, product_id, product_name, pricing_version, inputs, breakdown, total_premium, currency,
             calculation_hash, status, expires_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open', now() + make_interval(days => $11), $12) RETURNING *`,
          [randomUUID(), clientId, product.productId, product.name, product.version, JSON.stringify(inputs), JSON.stringify(calc.breakdown), calc.totalPremium, product.currency, calc.calculationHash, QUOTE_TTL_DAYS, c.principal.userId],
        );
        const r = rows[0]!;
        await enqueueEvent(q, "quote-policy", {
          eventType: "QuoteCreated",
          aggregateType: "Quote",
          aggregateId: r.id,
          aggregateVersion: 1,
          actor: c.actor,
          correlationId: c.correlationId,
          causationId: c.operationId,
          payload: { quoteId: r.id, clientId, productId: product.productId, pricingVersion: product.version, totalPremium: calc.totalPremium, currency: product.currency, expiresAt: r.expires_at, calculationHash: calc.calculationHash },
        });
        return r;
      });
      reply.status(201);
      return { ...toQuote(quote), operationId: c.operationId };
    },
  );

  app.get(
    "/v1/quotes",
    { schema: { tags: ["quotes"], querystring: listQuerySchema({ clientId: { type: "string", format: "uuid" }, productId: { type: "string", format: "uuid" }, status: { enum: ["open", "converted"] } }) } },
    async (req) => {
      const { principal } = ctx(req);
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where()
        .addRaw((p) => clientScope(principal, "client_id", p))
        .add("client_id = ?", qs.clientId)
        .add("product_id = ?", qs.productId)
        .add("status = ?", qs.status);
      return pageQuery(db, { from: "quotes", where, list: parseList(qs, { createdAt: "created_at", totalPremium: "total_premium" }, "createdAt:desc"), map: toQuote });
    },
  );

  app.get("/v1/quotes/:id", { schema: { tags: ["quotes"], params: idParam } }, async (req) => toQuote(await loadOwned(db, req, "quotes", "Quote")));

  /** Recomputes the premium from the stored inputs and pricing version (AC-QUO-01 auditability). */
  app.get("/v1/quotes/:id/verification", { schema: { tags: ["quotes"], params: idParam } }, async (req) => {
    const quote = await loadOwned(db, req, "quotes", "Quote");
    const { rows } = await db.query("SELECT snapshot FROM product_versions WHERE product_id = $1 AND version = $2", [quote.product_id, quote.pricing_version]);
    const calc = calculatePremium(json(rows[0]!.snapshot), json(quote.inputs));
    return { matches: calc.calculationHash === quote.calculation_hash && calc.totalPremium === quote.total_premium, calculationHash: calc.calculationHash };
  });

  app.post("/v1/quotes/:id/convert", { schema: { tags: ["quotes"], params: idParam } }, async (req, reply) => {
    const c = ctx(req);
    requireRole(req, "client", "agent");
    const policy = await db.tx(async (q) => {
      const quote = await loadOwned(q, req, "quotes", "Quote", true);
      if (quote.status !== "open") throw invalidState("Quote has already been converted");
      if (Date.parse(quote.expires_at) < Date.now()) throw new AppError(409, "QUOTE_EXPIRED", "Quote has expired; request a new quote");
      const product = json((await q.query("SELECT snapshot FROM product_versions WHERE product_id=$1 AND version=$2", [quote.product_id, quote.pricing_version])).rows[0]!.snapshot) as ProductSnapshot;
      const inputs = json(quote.inputs) as QuoteInputs;
      const coverages = product.coverages.filter((cv) => inputs.coverageCodes.includes(cv.code)).map((cv) => ({ code: cv.code, name: cv.name }));
      const seq = (await q.query<{ n: number }>("SELECT nextval('policy_number_seq')::int AS n")).rows[0]!.n;
      const policyNumber = `POL-${new Date().getUTCFullYear()}-${String(seq).padStart(6, "0")}`;
      const { rows } = await q.query(
        `INSERT INTO policies (id, policy_number, quote_id, client_id, product_id, product_name, coverages, sum_insured, premium, currency, term_months, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft') RETURNING *`,
        [randomUUID(), policyNumber, quote.id, quote.client_id, quote.product_id, quote.product_name, JSON.stringify(coverages), inputs.sumInsured, quote.total_premium, quote.currency, inputs.termMonths],
      );
      const p = rows[0]!;
      await q.query("UPDATE quotes SET status='converted', policy_id=$2 WHERE id=$1", [quote.id, p.id]);
      await q.query("INSERT INTO policy_history (policy_id, from_status, to_status, actor_id) VALUES ($1, NULL, 'draft', $2)", [p.id, c.actor.id]);
      await enqueueEvent(q, "quote-policy", {
        eventType: "QuoteConverted",
        aggregateType: "Quote",
        aggregateId: quote.id,
        aggregateVersion: 2,
        actor: c.actor,
        correlationId: c.correlationId,
        causationId: c.operationId,
        payload: { quoteId: quote.id, policyId: p.id, clientId: quote.client_id },
      });
      return p;
    });
    reply.status(201);
    return { ...toPolicy(policy), operationId: c.operationId };
  });

  // ---------------------------------------------------------------- policies
  app.get(
    "/v1/policies",
    {
      schema: {
        tags: ["policies"],
        querystring: listQuerySchema({
          status: { enum: ["draft", "under_review", "approved", "rejected", "active", "cancelled", "expired"] },
          clientId: { type: "string", format: "uuid" },
          productId: { type: "string", format: "uuid" },
        }),
      },
    },
    async (req) => {
      const { principal } = ctx(req);
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where()
        .addRaw((p) => clientScope(principal, "client_id", p))
        .add("status = ?", qs.status)
        .add("client_id = ?", qs.clientId)
        .add("product_id = ?", qs.productId);
      return pageQuery(db, { from: "policies", where, list: parseList(qs, { createdAt: "created_at", policyNumber: "policy_number", endDate: "end_date", status: "status" }, "createdAt:desc"), map: toPolicy });
    },
  );

  app.get("/v1/policies/:id", { schema: { tags: ["policies"], params: idParam } }, async (req) => {
    const p = await loadOwned(db, req, "policies", "Policy");
    const h = await db.query("SELECT from_status, to_status, actor_id, reason, at FROM policy_history WHERE policy_id=$1 ORDER BY id", [p.id]);
    return { ...toPolicy(p), history: h.rows.map((r) => ({ from: r.from_status, to: r.to_status, actorId: r.actor_id, reason: r.reason, at: r.at })) };
  });

  /** Shared shape for every policy transition endpoint. */
  function transitionRoute(
    path: string,
    opts: { roles: ("client" | "agent" | "admin")[]; body?: object; audit?: string; run: (q: Queryable, p: Row, req: FastifyRequest) => Promise<Row> },
  ) {
    app.post(path, { schema: { tags: ["policies"], params: idParam, ...(opts.body ? { body: opts.body } : {}) } }, async (req) => {
      const c = ctx(req);
      requireRole(req, ...opts.roles);
      return db.tx(async (q) => {
        const policy = await loadOwned(q, req, "policies", "Policy", true);
        const updated = await opts.run(q, policy, req);
        if (opts.audit && c.principal.role === "admin") {
          await writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action: opts.audit, resourceType: "Policy", resourceId: policy.id, outcome: "success", correlationId: c.correlationId, operationId: c.operationId, details: { from: policy.status, to: updated.status } });
        }
        return { ...toPolicy(updated), operationId: c.operationId };
      });
    });
  }

  transitionRoute("/v1/policies/:id/submit", {
    roles: ["client", "agent"],
    run: async (q, p, req) => {
      const rules = json((await q.query("SELECT rules FROM underwriting_rules WHERE id = 1")).rows[0]!.rules) as UnderwritingRules;
      const inputs = json((await q.query("SELECT inputs FROM quotes WHERE id = $1", [p.quote_id])).rows[0]!.inputs) as QuoteInputs;
      const underwriting = evaluateUnderwriting(rules, p.sum_insured, inputs);
      return transitionPolicy(q, p, "under_review", ctx(req), {
        set: { underwriting },
        event: (u) => ({ type: "PolicySubmitted", payload: { policyId: u.id, policyNumber: u.policy_number, clientId: u.client_id, productId: u.product_id, underwriting } }),
      });
    },
  });

  transitionRoute("/v1/policies/:id/approve", {
    roles: ["admin"],
    audit: "policy.approve",
    run: (q, p, req) =>
      transitionPolicy(q, p, "approved", ctx(req), {
        event: (u) => ({ type: "PolicyApproved", payload: { policyId: u.id, policyNumber: u.policy_number, clientId: u.client_id, premium: u.premium, currency: u.currency, termMonths: u.term_months, sumInsured: u.sum_insured } }),
      }),
  });

  transitionRoute("/v1/policies/:id/reject", {
    roles: ["admin"],
    body: reasonBody,
    audit: "policy.reject",
    run: (q, p, req) => {
      const { reason } = req.body as { reason: string };
      return transitionPolicy(q, p, "rejected", ctx(req), {
        reason,
        event: (u) => ({ type: "PolicyRejected", payload: { policyId: u.id, policyNumber: u.policy_number, clientId: u.client_id, reason } }),
      });
    },
  });

  transitionRoute("/v1/policies/:id/cancel", {
    roles: ["client", "agent", "admin"],
    body: reasonBody,
    audit: "policy.cancel",
    run: (q, p, req) => {
      const { reason } = req.body as { reason: string };
      // R10: only admins may cancel an active policy.
      if (p.status === "active" && ctx(req).principal.role !== "admin") throw forbidden("Only an admin can cancel an active policy");
      return transitionPolicy(q, p, "cancelled", ctx(req), {
        reason,
        event: (u) => ({ type: "PolicyCancelled", payload: { policyId: u.id, policyNumber: u.policy_number, clientId: u.client_id, reason, previousStatus: p.status } }),
      });
    },
  });

  // ------------------------------------------------------- underwriting rules
  app.get("/v1/underwriting-rules", { schema: { tags: ["underwriting"] } }, async (req) => {
    requireRole(req, "admin");
    return json((await db.query("SELECT rules FROM underwriting_rules WHERE id = 1")).rows[0]!.rules);
  });

  app.put(
    "/v1/underwriting-rules",
    {
      schema: {
        tags: ["underwriting"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["maxAutoApproveSumInsured", "maxAutoApproveAge", "referRiskFactors"],
          properties: {
            maxAutoApproveSumInsured: { type: "integer", minimum: 0 },
            maxAutoApproveAge: { type: "integer", minimum: 0, maximum: 120 },
            referRiskFactors: { type: "object", additionalProperties: { type: "array", items: { type: "string", maxLength: 40 } } },
          },
        },
      },
    },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "admin");
      await db.tx(async (q) => {
        await q.query("UPDATE underwriting_rules SET rules = $1, updated_at = now() WHERE id = 1", [JSON.stringify(req.body)]);
        await writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action: "underwriting_rules.update", resourceType: "UnderwritingRules", resourceId: "1", outcome: "success", correlationId: c.correlationId, operationId: c.operationId, details: req.body as Record<string, unknown> });
      });
      return { ...(req.body as object), operationId: c.operationId };
    },
  );
}
