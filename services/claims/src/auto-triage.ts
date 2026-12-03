/**
 * Automatic approval of small, clean claims (AC-CLM-05). A claim is approved without an assessor only when the amount
 * is within CLAIMS_AUTO_APPROVE_MAX and both the AI model and the deterministic rules find nothing wrong with the
 * claim, its policy and every attached document. It never rejects or pays: anything doubtful is left to an admin, with
 * the reasons stored on the review.
 */
import { randomUUID } from "node:crypto";
import { enqueueEvent, formatMoney, writeAudit, type Db, type Logger, type Queryable, type Row } from "@insurance/platform";
import { RulesClaimsAI, type ClaimsAI, type ReviewInput, type ReviewResult } from "./assistant.ts";
import { buildReviewInput } from "./review-input.ts";
import { sanitizeReview, storeReview, type SanitizedReview } from "./review.ts";

export const AUTO_APPROVAL_ACTOR = { id: "auto-approval", role: "system" as const };
/** How long a claim waits for its documents to be analysed before it is left to an admin. */
export const DOCUMENT_WAIT_MS = 24 * 3600_000;
/** How often a waiting claim is looked at again (a DocumentAnalyzed event also wakes it). */
const RECHECK_MS = 5 * 60_000;

/** CLAIMS_AUTO_APPROVE_MAX in whole rupees (unset or 0 = off), returned in paise. */
export function autoApproveMaxFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAIMS_AUTO_APPROVE_MAX?.trim() || "0";
  if (!/^\d+$/.test(raw)) throw new Error(`CLAIMS_AUTO_APPROVE_MAX must be a whole number of rupees (got "${raw}")`);
  return Number(raw) * 100;
}

/** Queues a claim for triage inside the caller's transaction; resets any earlier outcome (e.g. after an edit). */
export async function queueTriage(q: Queryable, claimId: string): Promise<void> {
  await q.query(
    `INSERT INTO claim_auto_triage (claim_id) VALUES ($1)
     ON CONFLICT (claim_id) DO UPDATE SET done = false, due_at = now(), queued_at = now(), outcome = NULL`,
    [claimId],
  );
}

/** A document result arrived: wake any waiting triage of a submitted claim that references it. */
export async function wakeTriageForDocument(q: Queryable, clientId: string, documentId: string): Promise<void> {
  await q.query(
    `UPDATE claim_auto_triage SET due_at = now()
      WHERE NOT done AND claim_id IN (SELECT id FROM claims WHERE client_id = $1 AND status = 'submitted' AND document_ids @> jsonb_build_array($2::text))`,
    [clientId, documentId],
  );
}

/**
 * Every reason the claim may not be approved automatically; approval needs an empty list. Pure, so each rule is
 * testable on its own. `rules` is the offline engine's review and `model` the AI's (after server-side sanitising).
 */
export function autoApprovalBlockers(input: ReviewInput, rules: ReviewResult, model: SanitizedReview, maxPaise: number): string[] {
  const { claim, policy } = input;
  const out: string[] = [];
  if (maxPaise <= 0) out.push("Automatic approval is turned off");
  if (claim.amountClaimed > maxPaise) out.push(`${formatMoney(claim.amountClaimed)} is above the automatic-approval limit of ${formatMoney(maxPaise)}`);
  if (claim.amountClaimed > policy.sumInsured) out.push("The amount is above the sum insured");
  if (claim.status !== "submitted") out.push(`The claim is ${claim.status}`);
  if (policy.status !== "active") out.push(`The policy is ${policy.status}`);
  if ((policy.startDate && claim.incidentDate < policy.startDate) || (policy.endDate && claim.incidentDate > policy.endDate)) out.push("The incident is outside the policy period");

  if (model.source === "rules") out.push("No AI model reviewed the claim");
  else if (model.review.recommendation !== "approve") out.push(`The AI review recommends ${model.review.recommendation.replace("_", " ")}`);
  // Any concern the model raises (of any severity) leaves the claim for an assessor.
  for (const f of model.review.riskFlags) out.push(`AI: ${f.flag}`);

  if (rules.review.recommendation !== "approve") out.push("The standard checks do not recommend approval");
  for (const m of rules.review.missingInformation) out.push(`Missing: ${m}`);
  for (const f of rules.review.riskFlags) out.push(`Check: ${f.flag}`);

  if (!input.documents.length) out.push("No documents are attached");
  input.documents.forEach((d, i) => {
    if (d.status !== "analysed") return; // already listed as missing information by the rules
    const failed = Object.entries(d.checks).filter(([, v]) => v === false).map(([k]) => k);
    if (failed.length) out.push(`Document ${i + 1} failed: ${failed.join(", ")}`);
  });
  if (input.documents.length && !input.documents.some((d) => d.checks.nameMatchesClaimant === true)) out.push("No document names the claimant");
  return [...new Set(out)];
}

/** One pass of the triage queue. The model call happens outside any transaction; the decision is one transaction. */
export async function runAutoTriage(db: Db, ai: ClaimsAI, log: Logger, maxPaise: number, batch = 5): Promise<number> {
  const due = await db.query("SELECT claim_id, queued_at FROM claim_auto_triage WHERE NOT done AND due_at <= now() ORDER BY due_at LIMIT $1", [batch]);
  const rules = new RulesClaimsAI();
  for (const t of due.rows) {
    const claimId = t.claim_id as string;
    try {
      const claim = (await db.query("SELECT * FROM claims WHERE id = $1", [claimId])).rows[0];
      if (!claim || claim.status !== "submitted" || maxPaise <= 0 || claim.amount_claimed > maxPaise) {
        await finish(db, claimId, { approved: false, reasons: [claim ? "No longer eligible for automatic approval" : "Claim not found"] });
        continue;
      }
      const input = await buildReviewInput(db, claim);
      if (input.documents.some((d) => d.status === "pending")) {
        if (Date.now() - Date.parse(t.queued_at as string) > DOCUMENT_WAIT_MS) {
          await finish(db, claimId, { approved: false, reasons: ["Documents were not analysed within 24 hours"] });
        } else {
          await db.query("UPDATE claim_auto_triage SET due_at = now() + make_interval(secs => $2::double precision) WHERE claim_id = $1", [claimId, RECHECK_MS / 1000]);
        }
        continue;
      }
      const ruleReview = await rules.review(input);
      const reviewed = sanitizeReview(await ai.review(input), input);
      const blockers = autoApprovalBlockers(input, ruleReview, reviewed, maxPaise);
      await decide(db, claim, input, reviewed, blockers);
    } catch (err) {
      log.warn({ err, claimId }, "automatic claim triage failed; retrying later");
      await db.query(
        `UPDATE claim_auto_triage SET attempts = attempts + 1, due_at = now() + make_interval(secs => 60 * (attempts + 1)),
           done = attempts + 1 >= 3, outcome = CASE WHEN attempts + 1 >= 3 THEN $2::jsonb ELSE outcome END
         WHERE claim_id = $1`,
        [claimId, JSON.stringify({ approved: false, reasons: ["Automatic triage failed; an assessor will review the claim"] })],
      );
    }
  }
  return due.rows.length;
}

async function finish(db: Queryable, claimId: string, outcome: { approved: boolean; reasons: string[] }) {
  await db.query("UPDATE claim_auto_triage SET done = true, outcome = $2 WHERE claim_id = $1", [claimId, JSON.stringify(outcome)]);
}

/** Stores the review and, when nothing blocks it, approves the claim, all in one transaction. */
async function decide(db: Db, claim: Row, input: ReviewInput, reviewed: SanitizedReview, blockers: string[]) {
  const correlationId = `auto-triage-${randomUUID()}`;
  const operationId = randomUUID();
  await db.tx(async (q) => {
    const current = (await q.query("SELECT * FROM claims WHERE id = $1 FOR UPDATE", [claim.id])).rows[0]!;
    // An admin or the claimant acted while the model was thinking: decide nothing on stale data.
    if (current.status !== "submitted" || current.version !== claim.version) blockers = [...blockers, "The claim changed during automatic triage"];
    const outcome = { approved: blockers.length === 0, reasons: blockers };
    const review = await storeReview(q, claim.id, reviewed, input, "auto", null, outcome);
    await q.query("UPDATE claim_auto_triage SET done = true, outcome = $2 WHERE claim_id = $1", [claim.id, JSON.stringify(outcome)]);
    if (!outcome.approved) return;

    let row = current;
    for (const to of ["under_review", "approved"] as const) {
      const from = row.status as string;
      row = (
        await q.query(
          `UPDATE claims SET status = $2, approved_amount = CASE WHEN $2 = 'approved' THEN amount_claimed ELSE approved_amount END,
             version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
          [claim.id, to],
        )
      ).rows[0]!;
      const reason = to === "approved" ? `Auto-approved: ${formatMoney(row.amount_claimed)} within the automatic-approval limit, documents verified, no risk flags` : null;
      await q.query("INSERT INTO claim_history (claim_id, kind, from_status, to_status, text, actor_id, actor_role) VALUES ($1,'status',$2,$3,$4,$5,$6)", [
        claim.id,
        from,
        to,
        reason,
        AUTO_APPROVAL_ACTOR.id,
        AUTO_APPROVAL_ACTOR.role,
      ]);
      await enqueueEvent(q, "claims", {
        eventType: "ClaimStatusChanged",
        aggregateType: "Claim",
        aggregateId: claim.id,
        aggregateVersion: row.version,
        actor: AUTO_APPROVAL_ACTOR,
        correlationId,
        causationId: operationId,
        payload: { claimId: claim.id, claimNumber: row.claim_number, policyId: row.policy_id, clientId: row.client_id, from, to, reason, approvedAmount: row.approved_amount },
      });
    }
    await writeAudit(q, {
      actorId: AUTO_APPROVAL_ACTOR.id,
      actorRole: AUTO_APPROVAL_ACTOR.role,
      action: "claim.auto_approved",
      resourceType: "Claim",
      resourceId: claim.id,
      outcome: "success",
      correlationId,
      operationId,
      details: { reviewId: review.id, source: reviewed.source, model: reviewed.model, approvedAmount: row.approved_amount, documents: input.documents.map((d) => ({ documentId: d.documentId, type: d.documentType, checks: d.checks })) },
    });
  });
}
