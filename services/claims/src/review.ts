import { randomUUID } from "node:crypto";
import type { Queryable, Row } from "@insurance/platform";
import type { ClaimReview, ReviewInput, ReviewResult } from "./assistant.ts";
import type { WordingClause } from "./wording.ts";

export interface SanitizedReview {
  review: Omit<ClaimReview, "citations">;
  citations: WordingClause[];
  source: ReviewResult["source"];
  model: string | null;
}

/** Outcome of an automatic triage (AC-CLM-05), stored with its review. */
export interface AutoApprovalOutcome {
  approved: boolean;
  reasons: string[];
}

/**
 * Server-side checks on any review, whoever produced it: citations must be clauses retrieved for this claim (stored with
 * their text so a review keeps the wording it was based on), and a suggested payout is capped at the amount claimed
 * and the sum insured (AC-AI-03, AC-AI-06).
 */
export function sanitizeReview(result: ReviewResult, input: ReviewInput): SanitizedReview {
  const { citations: citedIds, ...review } = result.review;
  const byId = new Map(input.wording.map((w) => [w.clauseId, w]));
  const citations = [...new Set(Array.isArray(citedIds) ? citedIds : [])]
    .filter((id) => typeof id === "string" && byId.has(id))
    .slice(0, 6)
    .map((id) => byId.get(id)!);
  if (review.suggestedApprovedAmount !== null) {
    review.suggestedApprovedAmount = Math.max(0, Math.min(review.suggestedApprovedAmount, input.claim.amountClaimed, input.policy.sumInsured));
  }
  return { review, citations, source: result.source, model: result.model };
}

/** What the assessor sees about the inputs, computed by the app rather than the model (AC-AI-09). */
export function evidenceSummary(input: ReviewInput) {
  return {
    claimant: input.claimant,
    documents: input.documents.map((d) => ({
      documentId: d.documentId,
      status: d.status,
      reason: d.reason,
      documentType: d.documentType,
      summary: d.summary,
      concerns: d.concerns,
      totalAmount: d.totalAmount,
      checks: d.checks,
    })),
    otherClaims: input.claimHistory.length,
    sameIncidentDate: input.claimHistory.some((h) => h.sameIncidentDate),
  };
}

export async function storeReview(
  q: Queryable,
  claimId: string,
  r: SanitizedReview,
  input: ReviewInput,
  trigger: "manual" | "auto",
  requestedBy: string | null,
  autoApproval: AutoApprovalOutcome | null = null,
): Promise<Row> {
  const body = { ...r.review, citations: r.citations, evidence: evidenceSummary(input), autoApproval };
  const { rows } = await q.query(
    "INSERT INTO claim_ai_reviews (id, claim_id, source, model, review, requested_by, trigger) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
    [randomUUID(), claimId, r.source, r.model, JSON.stringify(body), requestedBy, trigger],
  );
  return rows[0]!;
}
