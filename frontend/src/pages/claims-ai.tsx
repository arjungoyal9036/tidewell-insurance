import { useEffect, useRef, useState } from "react";
import { api, money, type User } from "../api.ts";
import { Card, FormError, Status, useData, useSubmit } from "../ui.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = Record<string, any>;

export interface ClaimDraft {
  policyId: string | null;
  type: string | null;
  incidentDate: string | null;
  description: string | null;
  amountClaimed: number | null;
}

/** A policy-wording clause the assistant relied on (server-validated: always from the client's own products). */
export interface Citation {
  clauseId: string;
  productName: string;
  ref: string;
  kind: "coverage" | "exclusion" | "condition";
  title: string;
  text: string;
  includedInPolicy: boolean | null;
}

const KIND_LABEL: Record<Citation["kind"], string> = { coverage: "What's covered", exclusion: "Exclusion", condition: "Condition" };

/** The clauses behind an AI answer or review, each expandable to the exact wording. */
function Citations({ items, heading = "From your policy wording", notHeld = "not in your policy" }: { items: Citation[]; heading?: string; notHeld?: string }) {
  return (
    <div className="citations">
      <strong className="small">{heading}</strong>
      {items.map((c) => (
        <details key={c.clauseId}>
          <summary>
            {c.productName} §{c.ref} · {c.title} <span className="muted small">({KIND_LABEL[c.kind]}{c.includedInPolicy === false ? `, ${notHeld}` : ""})</span>
          </summary>
          <p className="small">{c.text}</p>
        </details>
      ))}
    </div>
  );
}

const SOURCES: Record<string, { label: string; title: string }> = {
  claude: { label: "AI · Claude", title: "Answered by Claude" },
  "azure-openai": { label: "AI · Azure OpenAI", title: "Answered by an Azure OpenAI model" },
  rules: { label: "offline assistant", title: "Offline assistant (no AI model configured, or the model was unavailable)" },
};

const SourceBadge = ({ source, model }: { source: string; model?: string | null }) => {
  const s = SOURCES[source] ?? SOURCES.rules!;
  return (
    <span className="badge" title={model ? `${s.title} (${model})` : s.title}>
      {s.label}
    </span>
  );
};

/** Chat helper for clients (and agents on behalf of a client): prepares a claim draft and explains claim status. */
export function ClaimsAssistant({ user, onDraft }: { user: User; onDraft: (d: ClaimDraft) => void }) {
  const clients = useData(() => (user.role === "agent" ? api<{ items: Any[] }>("/customers/v1/customers?limit=100") : Promise.resolve({ items: [] })), [user.role]);
  const [clientId, setClientId] = useState("");
  const [messages, setMessages] = useState<{ role: "user" | "assistant"; content: string }[]>([]);
  const [input, setInput] = useState("");
  const [last, setLast] = useState<{ draft: ClaimDraft | null; citations: Citation[]; source: string } | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: "nearest" });
  }, [messages]);

  const send = useSubmit(async (text: string) => {
    const next = [...messages, { role: "user" as const, content: text }];
    setMessages(next);
    setInput("");
    const res = await api<Any>("/claims/v1/claims/assistant", { method: "POST", body: { messages: next, ...(clientId ? { clientId } : {}) } });
    setMessages([...next, { role: "assistant", content: res.reply }]);
    setLast({ draft: res.draft, citations: res.citations ?? [], source: res.source });
  });

  const draft = last?.draft;
  const hasDraft = draft && Object.values(draft).some((v) => v !== null);
  return (
    <Card title="Claims assistant" actions={last && <SourceBadge source={last.source} />}>
      {user.role === "agent" && (
        <label>
          Helping client
          <select value={clientId} onChange={(e) => { setClientId(e.target.value); setMessages([]); setLast(null); }}>
            <option value="">Select a client…</option>
            {clients.data?.items.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
          </select>
        </label>
      )}
      <div className="chat" aria-live="polite">
        {messages.length === 0 && (
          <p className="muted">Describe what happened, for example: "A pipe burst and flooded my kitchen on 2026-11-20, repairs cost ₹45,000." You can also ask whether something is covered ("Is flood damage covered?") or about the status of a claim.</p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`bubble ${m.role}`}>{m.content}</div>
        ))}
        {send.busy && <div className="bubble assistant muted" aria-busy="true">Thinking…</div>}
        <div ref={bottom} />
      </div>
      <FormError error={send.error} />
      {last && last.citations.length > 0 && <Citations items={last.citations} />}
      {hasDraft && (
        <div className="draft">
          <strong>Suggested claim draft</strong>
          <div className="muted small">
            {[draft!.type, draft!.incidentDate, draft!.amountClaimed ? money(draft!.amountClaimed) : null].filter(Boolean).join(" · ") || "partial"}
          </div>
          <button type="button" className="secondary" onClick={() => onDraft(draft!)}>Use this draft in the claim form</button>
        </div>
      )}
      <form className="form inline" onSubmit={(e) => { e.preventDefault(); if (input.trim()) void send.submit(input.trim()); }}>
        <input aria-label="Message the claims assistant" placeholder="Type a message…" value={input} maxLength={4000} disabled={send.busy || (user.role === "agent" && !clientId)} onChange={(e) => setInput(e.target.value)} />
        <button disabled={send.busy || !input.trim()}>Send</button>
        {messages.length > 0 && <button type="button" className="link" onClick={() => { setMessages([]); setLast(null); }}>New conversation</button>}
      </form>
      <p className="muted small">The assistant helps you prepare a claim; it can't submit, approve or pay claims. An assessor makes every decision.</p>
    </Card>
  );
}

/** Advisory triage for admins/assessors on the claim detail page. */
export function AIReviewPanel({ claimId }: { claimId: string }) {
  const [review, setReview] = useState<Any | null>(null);
  useEffect(() => {
    api<Any>(`/claims/v1/claims/${claimId}/ai-review`).then(setReview).catch(() => setReview(null));
  }, [claimId]);
  const run = useSubmit(async () => setReview(await api<Any>(`/claims/v1/claims/${claimId}/ai-review`, { method: "POST" })));
  return (
    <Card title="AI review" actions={review && <SourceBadge source={review.source} model={review.model} />}>
      {!review && <p className="muted">Get a triage summary, missing information, risk flags and a suggested next step, checked against this policy's wording.</p>}
      {review && (
        <>
          <p>{review.summary}</p>
          <p>
            Suggested next step: <Status value={review.recommendation} />
            {review.suggestedApprovedAmount !== null && <> — {money(review.suggestedApprovedAmount)}</>}
          </p>
          {review.missingInformation.length > 0 && (
            <>
              <strong>Missing information</strong>
              <ul>{review.missingInformation.map((m: string) => <li key={m}>{m}</li>)}</ul>
            </>
          )}
          {review.riskFlags.length > 0 && (
            <>
              <strong>Risk flags</strong>
              <ul>{review.riskFlags.map((f: Any) => <li key={f.flag}><Status value={f.severity} /> {f.flag}</li>)}</ul>
            </>
          )}
          <p className="muted small">{review.rationale}</p>
          {review.evidence && <EvidenceChecked evidence={review.evidence} />}
          {review.autoApproval && <AutoApprovalOutcome outcome={review.autoApproval} />}
          {review.citations?.length > 0 && <Citations items={review.citations} heading="Policy wording checked" notHeld="not in this policy" />}
          <p className="muted small">
            {review.trigger === "auto" ? "Run automatically when the claim was submitted" : "Advisory only"}. Generated {new Date(review.createdAt).toLocaleString()}; you make the decision unless it was approved automatically, and you can reopen it before payment.
          </p>
        </>
      )}
      <FormError error={run.error} />
      <button type="button" disabled={run.busy} onClick={() => void run.submit()}>{run.busy ? "Reviewing…" : review ? "Re-run AI review" : "Run AI review"}</button>
    </Card>
  );
}

const CHECK_LABELS: [key: string, label: string][] = [
  ["nameMatchesClaimant", "name matches claimant"],
  ["dobMatchesClaimant", "date of birth matches"],
  ["incidentDateMatchesClaim", "incident date matches"],
  ["datedWithinPolicyPeriod", "within policy period"],
];
const NOT_ANALYSED: Record<string, string> = {
  no_consent: "not read: no consent to AI reading",
  no_model: "not read: no AI model configured",
  failed: "not read: the AI could not read it",
  scanned_pdf: "not read: scanned PDF without text",
  not_claimants_document: "not uploaded for this claimant",
};

/** AC-AI-09: what the review was based on: the claimant (name, age, city only), each document's checks, claim history. */
export function EvidenceChecked({ evidence }: { evidence: Any }) {
  const c = evidence.claimant ?? {};
  return (
    <>
      <strong>Claimant</strong>
      <p>{c.name ?? "Name unknown"}{c.age !== null && c.age !== undefined ? `, age ${c.age}` : ""}{c.city ? `, ${c.city}` : ""}{c.profileComplete ? "" : " (profile incomplete)"}</p>
      <strong>Documents checked</strong>
      {evidence.documents?.length ? (
        <ul>
          {evidence.documents.map((d: Any, i: number) => (
            <li key={d.documentId}>
              Document {i + 1}: {d.status === "analysed" ? (d.documentType ?? "other").replaceAll("_", " ") : d.status === "pending" ? "still being read" : NOT_ANALYSED[d.reason] ?? d.status.replaceAll("_", " ")}
              {d.totalAmount !== null && d.totalAmount !== undefined && <> · {money(d.totalAmount)}</>}
              {d.summary && <div className="muted small">{d.summary}</div>}
              {d.status === "analysed" && (
                <div className="small">
                  {CHECK_LABELS.filter(([k]) => d.checks?.[k] !== null && d.checks?.[k] !== undefined).map(([k, label]) => (
                    <span key={k} className={d.checks[k] ? "check-ok" : "check-bad"}>{d.checks[k] ? "✓" : "✗"} {label} </span>
                  ))}
                </div>
              )}
              {d.concerns?.length > 0 && <div className="small">Concerns: {d.concerns.join("; ")}</div>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No documents attached.</p>
      )}
      <strong>Claim history</strong>
      <p>
        {evidence.otherClaims ? `${evidence.otherClaims} other claim(s) by this client` : "No other claims by this client"}
        {evidence.sameIncidentDate && <> · <Status value="high" /> another claim has the same incident date</>}
      </p>
    </>
  );
}

/** AC-CLM-05: whether the system approved the claim itself, and if not, why it was left for an assessor. */
export function AutoApprovalOutcome({ outcome }: { outcome: Any }) {
  return (
    <div className="auto-approval" role="status">
      <strong>{outcome.approved ? "Approved automatically" : "Not approved automatically"}</strong>
      {outcome.approved ? (
        <p className="small">The amount was within the automatic-approval limit, the AI and the standard checks both recommended approval, and every document passed its checks. Payment still needs an admin.</p>
      ) : (
        <ul className="small">{(outcome.reasons ?? []).map((r: string) => <li key={r}>{r}</li>)}</ul>
      )}
    </div>
  );
}
