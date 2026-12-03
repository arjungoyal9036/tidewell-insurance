import type { Queryable, Row } from "@insurance/platform";
import { EVIDENCE_TYPES, type DocumentChecks, type DocumentContext, type EvidenceType, type ReviewInput } from "./assistant.ts";
import { retrieveWording } from "./wording.ts";

const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
const DAY = 86_400_000;
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** Whole years between a date of birth and a day (both YYYY-MM-DD). */
export function ageOn(dob: string | null, day: string): number | null {
  if (!dob) return null;
  const [y, m, d] = dob.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = day.split("-").map(Number) as [number, number, number];
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

/** Lower-case letters only, so "Dr. CASEY  Client" and "casey client" compare equal; initials and order are ignored. */
const nameTokens = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|miss|dr|shri|smt|kumari|late)\b\.?/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);

/** A document names the claimant when every full word of the shorter name appears in the other. */
export function namesMatch(a: string, b: string): boolean {
  const [x, y] = [nameTokens(a), nameTokens(b)];
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every((t) => long.includes(t));
}

interface Analysis {
  documentType?: string;
  summary?: string;
  keyFacts?: string[];
  concerns?: string[];
  personName?: string | null;
  personDateOfBirth?: string | null;
  documentDate?: string | null;
  incidentDate?: string | null;
  issuer?: string | null;
  referenceNumber?: string | null;
  totalAmount?: number | null;
}

/**
 * One attached document for the reviewer (AC-AI-09). Only findings for the claimant's own documents count: claims never
 * checked document ownership at submission, so a foreign id is treated as unverified. The name and date of birth read
 * from the document are compared here and never passed on.
 */
/** The ways a date of birth can be written on an Indian document: 1990-04-12, 12/04/1990, 12-04-1990, 12.04.1990, 12/4/1990. */
function dateSpellings(iso: string | null | undefined): string[] {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  if (!m) return [];
  const [, y, mo, d] = m as unknown as [string, string, string, string];
  const out = new Set([iso!]);
  for (const dd of [d, String(Number(d))]) for (const mm of [mo, String(Number(mo))]) for (const sep of ["/", "-", "."]) out.add(`${dd}${sep}${mm}${sep}${y}`);
  return [...out];
}

/**
 * AC-AI-09: the date of birth is never sent to the claims model, even if the document reader repeated it in its free
 * text. Removes the claimant's and the document's date of birth in any common spelling, and any "DOB …" phrase.
 */
export function redactDateOfBirth(text: string, dobs: (string | null | undefined)[]): string {
  let out = text;
  for (const s of dobs.flatMap(dateSpellings).sort((a, b) => b.length - a.length)) out = out.split(s).join("[date of birth removed]");
  return out.replace(/\b(?:DOB|D\.O\.B\.?|date of birth|born on)[\s:.-]*(?:\[date of birth removed\]|[0-9][0-9./ -]{5,9}[0-9])/gi, "[date of birth removed]");
}

export function documentContext(
  documentId: string,
  finding: Row | undefined,
  claim: { clientId: string; incidentDate: string },
  claimant: { fullName: string | null; dateOfBirth: string | null },
  policy: { startDate: string | null; endDate: string | null },
): DocumentContext {
  const unverified: DocumentChecks = { consented: false, analysed: false, nameMatchesClaimant: null, dobMatchesClaimant: null, incidentDateMatchesClaim: null, datedWithinPolicyPeriod: null };
  const empty = { documentType: null, summary: null, keyFacts: [], concerns: [], documentDate: null, incidentDate: null, issuer: null, referenceNumber: null, totalAmount: null };
  if (!finding) return { documentId, status: "pending", reason: null, ...empty, checks: unverified };
  if (finding.client_id !== claim.clientId) return { documentId, status: "not_analysed", reason: "not_claimants_document", ...empty, checks: unverified };
  const consented = finding.reason !== "no_consent";
  if (finding.status !== "analysed") return { documentId, status: finding.status, reason: finding.reason, ...empty, checks: { ...unverified, consented } };

  const a = (json(finding.analysis) ?? {}) as Analysis;
  const docDate = a.documentDate ?? null;
  const incident = a.incidentDate ?? null;
  const inPeriod = (d: string) => (!policy.startDate || d >= policy.startDate) && (!policy.endDate || d <= policy.endDate);
  const clean = (t: string) => redactDateOfBirth(t, [claimant.dateOfBirth, a.personDateOfBirth]);
  return {
    documentId,
    status: "analysed",
    reason: null,
    documentType: EVIDENCE_TYPES.includes(a.documentType as EvidenceType) ? (a.documentType as EvidenceType) : "other",
    summary: a.summary ? clean(a.summary) : null,
    keyFacts: (a.keyFacts ?? []).map(clean),
    concerns: (a.concerns ?? []).map(clean),
    documentDate: docDate,
    incidentDate: incident,
    issuer: a.issuer ?? null,
    referenceNumber: a.referenceNumber ?? null,
    totalAmount: Number.isInteger(a.totalAmount) ? (a.totalAmount as number) : null,
    checks: {
      consented: true,
      analysed: true,
      nameMatchesClaimant: a.personName && claimant.fullName ? namesMatch(a.personName, claimant.fullName) : null,
      dobMatchesClaimant: a.personDateOfBirth && claimant.dateOfBirth ? a.personDateOfBirth === claimant.dateOfBirth : null,
      incidentDateMatchesClaim: incident ? Math.abs(days(incident, claim.incidentDate)) <= 3 : null,
      // A bill or report can be issued after the incident, so only an incident (or issue) date before cover started counts.
      datedWithinPolicyPeriod: incident ? inPeriod(incident) : docDate && policy.startDate ? docDate >= policy.startDate : null,
    },
  };
}

/** Everything the AI review sees about one claim (AC-AI-06, AC-AI-07, AC-AI-09). Uses only the given connection. */
export async function buildReviewInput(q: Queryable, claim: Row, today = new Date().toISOString().slice(0, 10)): Promise<ReviewInput> {
  const policy = (await q.query("SELECT * FROM policies WHERE id = $1", [claim.policy_id])).rows[0]!;
  const profile = (await q.query("SELECT * FROM client_profiles WHERE client_id = $1", [claim.client_id])).rows[0];
  const principal = (await q.query("SELECT display_name FROM principals WHERE user_id = $1", [claim.client_id])).rows[0];
  const prior = await q.query("SELECT status, amount_claimed, incident_date FROM claims WHERE policy_id = $1 AND id <> $2", [claim.policy_id, claim.id]);
  const others = await q.query(
    `SELECT c.claim_number, c.type, c.status, c.amount_claimed, c.approved_amount, c.incident_date, p.policy_number
       FROM claims c JOIN policies p ON p.id = c.policy_id
      WHERE c.client_id = $1 AND c.id <> $2 ORDER BY c.created_at DESC LIMIT 10`,
    [claim.client_id, claim.id],
  );
  const hist = await q.query("SELECT kind, from_status, to_status, at FROM claim_history WHERE claim_id = $1 AND kind IN ('status', 'assigned') ORDER BY id", [claim.id]);
  const notes = await q.query("SELECT text FROM claim_history WHERE claim_id = $1 AND kind = 'note' ORDER BY id", [claim.id]);
  const documentIds = json(claim.document_ids) as string[];
  const findings = documentIds.length ? (await q.query("SELECT * FROM document_findings WHERE document_id = ANY($1::uuid[])", [documentIds])).rows : [];
  const byId = new Map(findings.map((f) => [f.document_id as string, f]));

  const fullName = (profile?.full_name as string | null | undefined) ?? (principal?.display_name as string | undefined) ?? null;
  const dateOfBirth = (profile?.date_of_birth as string | null | undefined) ?? null;
  // RAG (AC-AI-06): wording of this claim's own policy product that best matches what the claimant described.
  const wording = await retrieveWording(q, [{ productId: policy.product_id as string | null, coverageCodes: json(policy.coverage_codes ?? []) as string[] }], claim.description, 6);

  return {
    claim: {
      claimNumber: claim.claim_number,
      type: claim.type,
      incidentDate: claim.incident_date,
      description: claim.description,
      amountClaimed: claim.amount_claimed,
      currency: claim.currency,
      documentCount: documentIds.length,
      status: claim.status,
      createdAt: claim.created_at,
    },
    policy: {
      sumInsured: policy.sum_insured,
      startDate: policy.start_date,
      endDate: policy.end_date,
      status: policy.status,
      productName: policy.product_name ?? null,
      coverages: (json(policy.coverage_codes ?? []) as string[]) ?? [],
    },
    claimant: { name: fullName, age: ageOn(dateOfBirth, today), city: (profile?.city as string | null | undefined) ?? null, profileComplete: Boolean(profile?.profile_complete) },
    documents: documentIds.map((id) =>
      documentContext(id, byId.get(id), { clientId: claim.client_id, incidentDate: claim.incident_date }, { fullName, dateOfBirth }, { startDate: policy.start_date, endDate: policy.end_date }),
    ),
    priorClaimsOnPolicy: prior.rows.map((p) => ({ status: p.status, amountClaimed: p.amount_claimed, incidentDate: p.incident_date })),
    claimHistory: others.rows.map((h) => ({
      claimNumber: h.claim_number,
      policyNumber: h.policy_number,
      type: h.type,
      status: h.status,
      amountClaimed: h.amount_claimed,
      approvedAmount: h.approved_amount,
      incidentDate: h.incident_date,
      sameIncidentDate: h.incident_date === claim.incident_date,
    })),
    statusHistory: hist.rows.map((h) => ({ kind: h.kind, from: h.from_status, to: h.to_status, at: h.at })),
    notes: notes.rows.map((n) => n.text),
    wording,
  };
}
