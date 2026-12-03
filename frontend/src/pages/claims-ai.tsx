import { useEffect, useRef, useState } from "react";
import { api, dateTime, label, money, type User } from "../api.ts";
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

const SUGGESTIONS = ["Is a burst pipe covered?", "Is flood damage covered?", "Where is my latest claim?"];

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
          <div className="chat-empty">
            <p className="muted">Describe what happened and I'll draft the claim for you, or ask whether something is covered.</p>
            <div className="chips">
              {SUGGESTIONS.map((q) => (
                <button key={q} type="button" className="chip" disabled={send.busy || (user.role === "agent" && !clientId)} onClick={() => void send.submit(q)}>{q}</button>
              ))}
            </div>
          </div>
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
      {!review && <p className="muted">Get a triage summary, missing information, risk flags and a suggested next step, checked against this policy's wording and the claimant's documents.</p>}
      {review && (
        <div className="review">
          {review.autoApproval && <AutoApprovalOutcome outcome={review.autoApproval} />}
          <div className="review-verdict">
            <span className="muted small">Suggested next step</span>
            <span><Status value={review.recommendation} />{review.suggestedApprovedAmount !== null && <strong> {money(review.suggestedApprovedAmount)}</strong>}</span>
          </div>
          <p>{review.summary}</p>
          {(review.missingInformation.length > 0 || review.riskFlags.length > 0) && (
            <div className="review-cols">
              {review.riskFlags.length > 0 && (
                <div>
                  <h3 className="subhead">Risk flags</h3>
                  <ul className="flag-list">{review.riskFlags.map((f: Any) => <li key={f.flag}><Status value={f.severity} /> <span>{f.flag}</span></li>)}</ul>
                </div>
              )}
              {review.missingInformation.length > 0 && (
                <div>
                  <h3 className="subhead">Missing information</h3>
                  <ul className="plain-list">{review.missingInformation.map((m: string) => <li key={m}>{m}</li>)}</ul>
                </div>
              )}
            </div>
          )}
          {review.evidence && <EvidenceChecked evidence={review.evidence} />}
          <details className="why">
            <summary>Why the AI suggests this</summary>
            <p className="small">{review.rationale}</p>
          </details>
          {review.citations?.length > 0 && <Citations items={review.citations} heading="Policy wording checked" notHeld="not in this policy" />}
          <p className="muted small">
            {review.trigger === "auto" ? "Run automatically when the claim was submitted" : "Advisory only"} · {dateTime(review.createdAt)}. You make the decision unless it was approved automatically, and you can reopen it before payment.
          </p>
        </div>
      )}
      <FormError error={run.error} />
      <button type="button" className={review ? "secondary" : ""} disabled={run.busy} onClick={() => void run.submit()}>{run.busy ? "Reviewing…" : review ? "Re-run AI review" : "Run AI review"}</button>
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
      <div className="review-facts">
        <div>
          <span className="muted small">Claimant</span>
          <span>{c.name ?? "Name unknown"}{c.age !== null && c.age !== undefined ? `, age ${c.age}` : ""}{c.city ? `, ${c.city}` : ""}{c.profileComplete ? "" : " (profile incomplete)"}</span>
        </div>
        <div>
          <span className="muted small">Claim history</span>
          <span>
            {evidence.otherClaims ? `${evidence.otherClaims} other claim(s) by this client` : "No other claims by this client"}
            {evidence.sameIncidentDate && <> · <Status value="high" /> another claim has the same incident date</>}
          </span>
        </div>
      </div>
      <h3 className="subhead">Documents checked</h3>
      {evidence.documents?.length ? (
        <ul className="doc-checks">
          {evidence.documents.map((d: Any, i: number) => (
            <li key={d.documentId} className={d.status === "analysed" ? "" : "unread"}>
              <div className="doc-title">
                <span>Document {i + 1}: {d.status === "analysed" ? label(d.documentType ?? "other").toLowerCase() : d.status === "pending" ? "still being read" : NOT_ANALYSED[d.reason] ?? label(d.status).toLowerCase()}</span>
                {d.totalAmount !== null && d.totalAmount !== undefined && <strong>{money(d.totalAmount)}</strong>}
              </div>
              {d.summary && <div className="muted small">{d.summary}</div>}
              {d.status === "analysed" && (
                <div className="check-chips">
                  {CHECK_LABELS.filter(([k]) => d.checks?.[k] !== null && d.checks?.[k] !== undefined).map(([k, text]) => (
                    <span key={k} className={d.checks[k] ? "check-ok" : "check-bad"}>{d.checks[k] ? "✓" : "✗"} {text} </span>
                  ))}
                </div>
              )}
              {d.concerns?.length > 0 && <div className="small concern">Concerns: {d.concerns.join("; ")}</div>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No documents attached.</p>
      )}
    </>
  );
}

/** AC-CLM-05: whether the system approved the claim itself, and if not, why it was left for an assessor. */
export function AutoApprovalOutcome({ outcome }: { outcome: Any }) {
  const reasons: string[] = outcome.reasons ?? [];
  return (
    <div className={`notice ${outcome.approved ? "ok" : "warn"}`} role="status">
      <div>
        <strong>{outcome.approved ? "Approved automatically" : "Not approved automatically"}</strong>
        {outcome.approved ? (
          <div className="small">The amount was within the automatic-approval limit, the AI and the standard checks both recommended approval, and every document passed its checks. Payment still needs an admin.</div>
        ) : (
          <>
            <div className="small">It needs an assessor because:</div>
            <ul className="small plain-list">{reasons.map((r) => <li key={r}>{r}</li>)}</ul>
          </>
        )}
      </div>
    </div>
  );
}
