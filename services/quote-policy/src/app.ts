import { fileURLToPath } from "node:url";
import { ServiceRuntime, applyIdentityChanged, enqueueEvent, loadMigrations, type Db, type EventBus, type Logger, type TokenVerifier } from "@insurance/platform";
import { addMonths, transitionPolicy } from "./policies.ts";
import { registerRoutes } from "./routes.ts";

export interface Deps {
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  logger?: Logger;
}

const SYSTEM = { id: "system", role: "system" as const };

export async function buildQuotePolicyService(deps: Deps): Promise<ServiceRuntime> {
  const rt = new ServiceRuntime({
    service: "quote-policy",
    description: "Quotes, premium calculation, underwriting, policy issuance and lifecycle",
    ...deps,
    migrations: loadMigrations(fileURLToPath(new URL("../migrations", import.meta.url))),
  });
  await rt.init();

  rt.on("IdentityChanged", async (e, q) => {
    await applyIdentityChanged(q, e);
  });

  // Keep every pricing version; only move the "current" pointer forward (out-of-order safe).
  rt.on("ProductUpdated", async (e, q) => {
    const snap = JSON.stringify(e.payload);
    await q.query("INSERT INTO product_versions (product_id, version, snapshot) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [e.aggregateId, e.payload.version, snap]);
    await q.query(
      `INSERT INTO products (id, version, snapshot) VALUES ($1,$2,$3)
       ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, snapshot = EXCLUDED.snapshot WHERE products.version < EXCLUDED.version`,
      [e.aggregateId, e.payload.version, snap],
    );
  });

  // Payment activates an approved policy; otherwise compensate so payments refunds (AC-POL-03).
  rt.on("PaymentSucceeded", async (e, q) => {
    const { rows } = await q.query("SELECT * FROM policies WHERE id = $1 FOR UPDATE", [e.payload.policyId]);
    const policy = rows[0];
    const c = { actor: SYSTEM, correlationId: e.correlationId, operationId: e.eventId };
    if (policy?.status === "active") return; // duplicate or second payment for the same policy
    if (policy?.status === "approved") {
      const startDate = e.occurredAt.slice(0, 10);
      const endDate = addMonths(startDate, policy.term_months);
      await transitionPolicy(q, policy, "active", c, {
        set: { start_date: startDate, end_date: endDate },
        event: (u) => ({
          type: "PolicyActivated",
          payload: {
            policyId: u.id,
            policyNumber: u.policy_number,
            clientId: u.client_id,
            productId: u.product_id,
            productName: u.product_name,
            sumInsured: u.sum_insured,
            premium: u.premium,
            currency: u.currency,
            coverages: typeof u.coverages === "string" ? JSON.parse(u.coverages) : u.coverages,
            startDate,
            endDate,
          },
        }),
      });
      return;
    }
    await enqueueEvent(q, "quote-policy", {
      eventType: "PolicyActivationFailed",
      aggregateType: "Policy",
      aggregateId: e.payload.policyId,
      aggregateVersion: policy?.version ?? 1,
      actor: SYSTEM,
      correlationId: e.correlationId,
      causationId: e.eventId,
      payload: {
        policyId: e.payload.policyId,
        clientId: e.payload.clientId,
        paymentId: e.payload.paymentId,
        invoiceId: e.payload.invoiceId,
        reason: policy ? `policy is ${policy.status}` : "policy not found",
      },
    });
  });

  registerRoutes(rt.app, deps.db);
  return rt;
}

/** Moves active policies past their end date to expired (run periodically). */
export async function expirePolicies(db: Db, today = new Date().toISOString().slice(0, 10)): Promise<number> {
  const { rows } = await db.query("SELECT id FROM policies WHERE status = 'active' AND end_date < $1", [today]);
  for (const { id } of rows) {
    await db.tx(async (q) => {
      const p = (await q.query("SELECT * FROM policies WHERE id = $1 FOR UPDATE", [id])).rows[0]!;
      if (p.status !== "active") return;
      await transitionPolicy(q, p, "expired", { actor: SYSTEM, correlationId: `expiry-${today}` }, {
        event: (u) => ({ type: "PolicyExpired", payload: { policyId: u.id, policyNumber: u.policy_number, clientId: u.client_id } }),
      });
    });
  }
  return rows.length;
}
