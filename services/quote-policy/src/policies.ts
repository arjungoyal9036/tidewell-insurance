import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enqueueEvent, invalidTransition, type Actor, type Queryable, type Row } from "@insurance/platform";

const vocab = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/vocabulary.json", import.meta.url)), "utf8"));
const TRANSITIONS: Record<string, string[]> = vocab.policyTransitions;

export const canTransition = (from: string, to: string) => TRANSITIONS[from]?.includes(to) ?? false;

const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

export const toPolicy = (r: Row) => ({
  id: r.id,
  policyNumber: r.policy_number,
  quoteId: r.quote_id,
  clientId: r.client_id,
  productId: r.product_id,
  productName: r.product_name,
  coverages: json(r.coverages),
  sumInsured: r.sum_insured,
  premium: r.premium,
  currency: r.currency,
  termMonths: r.term_months,
  status: r.status,
  underwriting: json(r.underwriting),
  startDate: r.start_date,
  endDate: r.end_date,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface EventCtx {
  actor: Actor;
  correlationId: string;
  operationId?: string;
}

/**
 * The single place a policy changes state (AC-POL-01): checks the state machine, bumps version, writes history,
 * and emits the event built by `event` (if any) — all on the caller's transaction.
 */
export async function transitionPolicy(
  q: Queryable,
  policy: Row,
  to: string,
  c: EventCtx,
  opts: { reason?: string | null; set?: Record<string, unknown>; event?: (p: Row) => { type: string; payload: object } | null } = {},
): Promise<Row> {
  if (!canTransition(policy.status, to)) throw invalidTransition("Policy", policy.status, to);
  const extra = Object.entries(opts.set ?? {});
  const assignments = extra.map(([col], i) => `${col} = $${i + 3}`).join(", ");
  const { rows } = await q.query(
    `UPDATE policies SET status = $2, version = version + 1, updated_at = now()${assignments ? ", " + assignments : ""}
     WHERE id = $1 RETURNING *`,
    [policy.id, to, ...extra.map(([, v]) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v))],
  );
  const updated = rows[0]!;
  await q.query("INSERT INTO policy_history (policy_id, from_status, to_status, actor_id, reason) VALUES ($1,$2,$3,$4,$5)", [
    policy.id,
    policy.status,
    to,
    c.actor.id,
    opts.reason ?? null,
  ]);
  const evt = opts.event?.(updated);
  if (evt) {
    await enqueueEvent(q, "quote-policy", {
      eventType: evt.type,
      aggregateType: "Policy",
      aggregateId: updated.id,
      aggregateVersion: updated.version,
      actor: c.actor,
      correlationId: c.correlationId,
      ...(c.operationId ? { causationId: c.operationId } : {}),
      payload: evt.payload,
    });
  }
  return updated;
}

export interface UnderwritingRules {
  maxAutoApproveSumInsured: number;
  maxAutoApproveAge: number;
  referRiskFactors: Record<string, string[]>;
}

/** Recommendation only: an admin always makes the final approve/reject decision. */
export function evaluateUnderwriting(rules: UnderwritingRules, sumInsured: number, inputs: { age: number; risk: Record<string, string> }) {
  const reasons: string[] = [];
  if (sumInsured > rules.maxAutoApproveSumInsured) reasons.push(`sum insured above ${rules.maxAutoApproveSumInsured}`);
  if (inputs.age > rules.maxAutoApproveAge) reasons.push(`applicant age above ${rules.maxAutoApproveAge}`);
  for (const [k, vals] of Object.entries(rules.referRiskFactors)) {
    if (inputs.risk[k] && vals.includes(inputs.risk[k])) reasons.push(`risk factor ${k}=${inputs.risk[k]}`);
  }
  return { recommendation: reasons.length ? ("refer" as const) : ("auto_approve" as const), reasons };
}

export function addMonths(isoDate: string, months: number): string {
  const d = new Date(isoDate + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}
