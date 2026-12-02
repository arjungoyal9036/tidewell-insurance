import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  AppError,
  ServiceRuntime,
  applyIdentityChanged,
  canAccessClient,
  clientScope,
  ctx,
  enqueueEvent,
  listQuerySchema,
  loadMigrations,
  notFound,
  ownershipDenied,
  pageQuery,
  parseList,
  requireRole,
  unprocessable,
  Where,
  withIdempotency,
  writeAudit,
  type Actor,
  type Db,
  type EventBus,
  type Logger,
  type Queryable,
  type Row,
  type TokenVerifier,
} from "@insurance/platform";
import { maskToken, type PaymentProvider } from "./provider.ts";

const idParam = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };

const toInvoice = (r: Row) => ({
  id: r.id,
  invoiceNumber: r.invoice_number,
  policyId: r.policy_id,
  policyNumber: r.policy_number,
  clientId: r.client_id,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  dueDate: r.due_date,
  createdAt: r.created_at,
});
const toPayment = (r: Row) => ({
  id: r.id,
  invoiceId: r.invoice_id,
  policyId: r.policy_id,
  clientId: r.client_id,
  amount: r.amount,
  refundedAmount: r.refunded_amount,
  currency: r.currency,
  status: r.status,
  method: r.method_masked,
  providerReference: r.provider_reference,
  failureCode: r.failure_code,
  failureMessage: r.failure_message,
  createdAt: r.created_at,
});
const toRefund = (r: Row) => ({ id: r.id, paymentId: r.payment_id, clientId: r.client_id, amount: r.amount, reason: r.reason, createdAt: r.created_at });

export interface Deps {
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  provider: PaymentProvider;
  logger?: Logger;
}

const SYSTEM: Actor = { id: "system", role: "system" };

export async function buildPaymentsService(deps: Deps): Promise<ServiceRuntime> {
  const { db, provider } = deps;
  const rt = new ServiceRuntime({
    service: "payments-billing",
    description: "Invoices, idempotent payments, refunds and payment history",
    db: deps.db,
    bus: deps.bus,
    verifier: deps.verifier,
    ...(deps.logger ? { logger: deps.logger } : {}),
    migrations: loadMigrations(fileURLToPath(new URL("../migrations", import.meta.url))),
  });
  await rt.init();

  /** Refund within the caller's transaction; enforces the captured-amount bound (AC-PAY-03). */
  async function refund(q: Queryable, payment: Row, amount: number, reason: string, actor: Actor, correlationId: string): Promise<Row> {
    if (payment.status !== "succeeded" && payment.status !== "partially_refunded") throw unprocessable("Only captured payments can be refunded");
    if (amount > payment.amount - payment.refunded_amount) throw unprocessable("Refund exceeds the refundable amount", [{ path: "/amount", message: `max ${payment.amount - payment.refunded_amount}` }]);
    await provider.refund({ reference: payment.provider_reference, amount });
    const refunded = payment.refunded_amount + amount;
    const full = refunded === payment.amount;
    await q.query("UPDATE payments SET refunded_amount = $2, status = $3 WHERE id = $1", [payment.id, refunded, full ? "refunded" : "partially_refunded"]);
    if (full) await q.query("UPDATE invoices SET status = 'refunded', updated_at = now() WHERE id = $1", [payment.invoice_id]);
    const { rows } = await q.query("INSERT INTO refunds (id, payment_id, client_id, amount, reason) VALUES ($1,$2,$3,$4,$5) RETURNING *", [randomUUID(), payment.id, payment.client_id, amount, reason]);
    const r = rows[0]!;
    await enqueueEvent(q, "payments-billing", {
      eventType: "RefundCompleted",
      aggregateType: "Refund",
      aggregateId: r.id,
      aggregateVersion: 1,
      actor,
      correlationId,
      payload: { refundId: r.id, paymentId: payment.id, invoiceId: payment.invoice_id, policyId: payment.policy_id, clientId: payment.client_id, amount, currency: payment.currency, reason },
    });
    return r;
  }

  // -------------------------------------------------------------- events
  rt.on("IdentityChanged", async (e, q) => {
    await applyIdentityChanged(q, e);
  });

  rt.on("PolicyApproved", async (e, q) => {
    const p = e.payload;
    const seq = (await q.query<{ n: number }>("SELECT nextval('invoice_number_seq')::int AS n")).rows[0]!.n;
    await q.query(
      `INSERT INTO invoices (id, invoice_number, policy_id, policy_number, client_id, amount, currency, status, due_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'open', (now() + interval '14 days')::date) ON CONFLICT (policy_id) DO NOTHING`,
      [randomUUID(), `INV-${new Date().getUTCFullYear()}-${String(seq).padStart(6, "0")}`, p.policyId, p.policyNumber, p.clientId, p.premium, p.currency],
    );
  });

  rt.on("PolicyCancelled", async (e, q) => {
    await q.query("UPDATE invoices SET status = 'void', updated_at = now() WHERE policy_id = $1 AND status = 'open'", [e.payload.policyId]);
  });

  // Compensation: the policy could not be activated, so give the money back (AC-POL-03).
  rt.on("PolicyActivationFailed", async (e, q) => {
    const payment = (await q.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [e.payload.paymentId])).rows[0];
    if (!payment || payment.status !== "succeeded") return;
    await refund(q, payment, payment.amount - payment.refunded_amount, `policy activation failed: ${e.payload.reason}`, SYSTEM, e.correlationId);
  });

  // -------------------------------------------------------------- routes
  const app = rt.app;

  async function owned(q: Queryable, table: string, id: string, label: string, principal: ReturnType<typeof ctx>["principal"], lock = false) {
    const { rows } = await q.query(`SELECT * FROM ${table} WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
    if (!rows[0]) throw notFound(label);
    if (!(await canAccessClient(q, principal, rows[0].client_id))) throw ownershipDenied(label);
    return rows[0];
  }

  function listRoute(path: string, table: string, map: (r: Row) => object, filters: Record<string, Record<string, unknown>>, sortable: Record<string, string>, adminOnly = false) {
    app.get(path, { schema: { tags: ["payments"], querystring: listQuerySchema(filters) } }, async (req) => {
      const { principal } = ctx(req);
      if (adminOnly) requireRole(req, "admin");
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where().addRaw((p) => clientScope(principal, "client_id", p));
      for (const f of Object.keys(filters)) where.add(`${f.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase())} = ?`, qs[f]);
      return pageQuery(db, { from: table, where, list: parseList(qs, sortable, "createdAt:desc"), map });
    });
    app.get(`${path}/:id`, { schema: { tags: ["payments"], params: idParam } }, async (req) => map(await owned(db, table, (req.params as { id: string }).id, table.slice(0, -1), ctx(req).principal)));
  }

  const uuid = { type: "string", format: "uuid" };
  listRoute("/v1/invoices", "invoices", toInvoice, { status: { enum: ["open", "paid", "void", "refunded"] }, policyId: uuid, clientId: uuid }, { createdAt: "created_at", amount: "amount", dueDate: "due_date" });
  listRoute("/v1/payments", "payments", toPayment, { status: { enum: ["succeeded", "failed", "partially_refunded", "refunded"] }, policyId: uuid, clientId: uuid }, { createdAt: "created_at", amount: "amount" });
  listRoute("/v1/refunds", "refunds", toRefund, { paymentId: uuid }, { createdAt: "created_at", amount: "amount" });

  app.post(
    "/v1/payments",
    {
      schema: {
        tags: ["payments"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["invoiceId", "paymentMethodToken"],
          properties: { invoiceId: uuid, paymentMethodToken: { type: "string", pattern: "^tok_[A-Za-z0-9_]{4,64}$" } },
        },
      },
    },
    async (req, reply) => {
      const c = ctx(req);
      requireRole(req, "client", "agent");
      const b = req.body as { invoiceId: string; paymentMethodToken: string };
      // AC-PAY-01: the whole charge runs at most once per Idempotency-Key.
      return withIdempotency(db, req, reply, "payments", async (q) => {
        const invoice = await owned(q, "invoices", b.invoiceId, "Invoice", c.principal, true);
        if (invoice.status !== "open") throw new AppError(409, "INVOICE_NOT_OPEN", `Invoice is ${invoice.status}`);
        const result = await provider.charge({ amount: invoice.amount, currency: invoice.currency, token: b.paymentMethodToken, idempotencyKey: String(req.headers["idempotency-key"]) });
        const ok = result.status === "succeeded";
        const { rows } = await q.query(
          `INSERT INTO payments (id, invoice_id, policy_id, client_id, amount, currency, status, method_masked, provider_reference, failure_code, failure_message, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
          [randomUUID(), invoice.id, invoice.policy_id, invoice.client_id, invoice.amount, invoice.currency, ok ? "succeeded" : "failed", maskToken(b.paymentMethodToken), result.reference ?? null, result.failureCode ?? null, result.failureMessage ?? null, c.principal.userId],
        );
        const p = rows[0]!;
        if (ok) await q.query("UPDATE invoices SET status = 'paid', updated_at = now() WHERE id = $1", [invoice.id]);
        const base = { paymentId: p.id, invoiceId: invoice.id, policyId: invoice.policy_id, clientId: invoice.client_id, amount: p.amount, currency: p.currency };
        await enqueueEvent(q, "payments-billing", {
          eventType: ok ? "PaymentSucceeded" : "PaymentFailed",
          aggregateType: "Payment",
          aggregateId: p.id,
          aggregateVersion: 1,
          actor: c.actor,
          correlationId: c.correlationId,
          causationId: c.operationId,
          payload: ok ? { ...base, providerReference: p.provider_reference } : { ...base, failureCode: p.failure_code, failureMessage: p.failure_message },
        });
        return { status: 201, body: { ...toPayment(p), operationId: c.operationId } };
      });
    },
  );

  app.post(
    "/v1/refunds",
    {
      schema: {
        tags: ["payments"],
        body: {
          type: "object",
          additionalProperties: false,
          required: ["paymentId", "reason"],
          properties: { paymentId: uuid, amount: { type: "integer", minimum: 1 }, reason: { type: "string", minLength: 3, maxLength: 500 } },
        },
      },
    },
    async (req, reply) => {
      const c = ctx(req);
      requireRole(req, "admin");
      const b = req.body as { paymentId: string; amount?: number; reason: string };
      return withIdempotency(db, req, reply, "refunds", async (q) => {
        const payment = (await q.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [b.paymentId])).rows[0];
        if (!payment) throw notFound("Payment");
        const r = await refund(q, payment, b.amount ?? payment.amount - payment.refunded_amount, b.reason, c.actor, c.correlationId);
        await writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action: "refund.create", resourceType: "Payment", resourceId: payment.id, outcome: "success", correlationId: c.correlationId, operationId: c.operationId, details: { amount: r.amount } });
        return { status: 201, body: { ...toRefund(r), operationId: c.operationId } };
      });
    },
  );

  return rt;
}
