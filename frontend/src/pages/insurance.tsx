import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, date, dateTime, label, money, upload, type Page, type User } from "../api.ts";
import { Card, DataView, FormError, Status, Table, useData, useSubmit } from "../ui.tsx";
import { AIReviewPanel, ClaimsAssistant } from "./claims-ai.tsx";
import { ClaimProgress, PolicyCard } from "./dashboard.tsx";
import { CheckIcon, ClaimIcon } from "../icons.tsx";
import { COVERAGE_EXPLAINERS, FACTOR_EXPLAINERS } from "../content.ts";
import { takePendingQuote } from "../public/Site.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = Record<string, any>;
const isEmpty = (p: Page<unknown>) => p.items.length === 0;

/** Agents and admins pick a client; clients always act for themselves. */
function ClientPicker({ user, value, onChange }: { user: User; value: string; onChange: (v: string) => void }) {
  const clients = useData(() => api<Page<Any>>("/customers/v1/customers?limit=100"), []);
  if (user.role === "client") return null;
  return (
    <label>
      Client
      <select value={value} onChange={(e) => onChange(e.target.value)} required>
        <option value="">Select a client…</option>
        {clients.data?.items.map((c) => (
          <option key={c.id} value={c.id}>
            {c.fullName} ({c.email})
          </option>
        ))}
      </select>
    </label>
  );
}

// ------------------------------------------------------------------------------------------------ quotes
export function Quotes({ user }: { user: User }) {
  const products = useData(() => api<Page<Any>>("/customers/v1/products?limit=100"), []);
  const quotes = useData(() => api<Page<Any>>("/policies/v1/quotes?limit=50"), []);
  const [form, setForm] = useState<Any>({ clientId: "", productId: "", coverageCodes: [], sumInsured: "", termMonths: "", age: "", risk: {} });
  // Carry over what the visitor chose in the public price estimator before signing in.
  useEffect(() => {
    const pending = takePendingQuote();
    if (pending) setForm((f: Any) => ({ ...f, ...pending, sumInsured: String(pending.sumInsured / 100) }));
  }, []);
  const [compare, setCompare] = useState<string[]>([]);
  const navigate = useNavigate();
  const product = products.data?.items.find((p) => p.id === form.productId);
  const create = useSubmit(
    () =>
      api("/policies/v1/quotes", {
        method: "POST",
        body: {
          ...(form.clientId ? { clientId: form.clientId } : {}),
          productId: form.productId,
          coverageCodes: form.coverageCodes,
          sumInsured: Math.round(Number(form.sumInsured) * 100),
          termMonths: Number(form.termMonths),
          age: Number(form.age),
          risk: form.risk,
        },
      }),
    quotes.reload,
  );
  const convert = useSubmit(async (id: string) => {
    const p = await api<Any>(`/policies/v1/quotes/${id}/convert`, { method: "POST" });
    navigate(`/policies/${p.id}`);
  });
  const selected = quotes.data?.items.filter((q) => compare.includes(q.id)) ?? [];

  return (
    <>
      <h1>Quotes</h1>
      <Card title="Request a quote">
        <DataView q={products} empty={isEmpty}>
          {(p) => (
            <form className="form" onSubmit={(e) => { e.preventDefault(); void create.submit(); }}>
              <ClientPicker user={user} value={form.clientId} onChange={(clientId) => setForm({ ...form, clientId })} />
              <label>
                Product
                <select value={form.productId} required onChange={(e) => {
                  const prod = p.items.find((x) => x.id === e.target.value);
                  setForm({ ...form, productId: e.target.value, coverageCodes: prod?.coverages.filter((c: Any) => c.required).map((c: Any) => c.code) ?? [], termMonths: prod?.bounds.allowedTermMonths[0] ?? "", risk: Object.fromEntries(Object.entries(prod?.pricing.riskFactors ?? {}).map(([k, v]) => [k, Object.keys(v as Any)[0]])) });
                }}>
                  <option value="">Select…</option>
                  {p.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </label>
              {product && (
                <>
                  <fieldset>
                    <legend>Coverages</legend>
                    {product.coverages.map((c: Any) => (
                      <label key={c.code} className="check">
                        <input type="checkbox" disabled={c.required} checked={form.coverageCodes.includes(c.code)} onChange={(e) => setForm({ ...form, coverageCodes: e.target.checked ? [...form.coverageCodes, c.code] : form.coverageCodes.filter((x: string) => x !== c.code) })} />
                        <span><strong>{c.name}</strong> {c.premium ? `(+${money(c.premium)}/yr)` : ""} {c.required && <em className="muted">included</em>}<br /><span className="muted small">{COVERAGE_EXPLAINERS[c.code] ?? c.description}</span></span>
                      </label>
                    ))}
                  </fieldset>
                  <label>Sum insured in ₹ ({money(product.bounds.minSumInsured)} – {money(product.bounds.maxSumInsured)})
                    <input type="number" required min={product.bounds.minSumInsured / 100} max={product.bounds.maxSumInsured / 100} value={form.sumInsured} onChange={(e) => setForm({ ...form, sumInsured: e.target.value })} />
                  </label>
                  <label>Term
                    <select value={form.termMonths} onChange={(e) => setForm({ ...form, termMonths: e.target.value })}>
                      {product.bounds.allowedTermMonths.map((t: number) => <option key={t} value={t}>{t} months</option>)}
                    </select>
                  </label>
                  <label>Applicant age
                    <input type="number" required min={product.bounds.minAge} max={product.bounds.maxAge} value={form.age} onChange={(e) => setForm({ ...form, age: e.target.value })} />
                  </label>
                  {Object.entries(product.pricing.riskFactors).map(([k, values]) => (
                    <label key={k}>{FACTOR_EXPLAINERS[k]?.label ?? k}
                      <select value={form.risk[k]} onChange={(e) => setForm({ ...form, risk: { ...form.risk, [k]: e.target.value } })}>
                        {Object.keys(values as Any).map((v) => <option key={v} value={v}>{FACTOR_EXPLAINERS[k]?.values?.[v] ?? v}</option>)}
                      </select>
                      {FACTOR_EXPLAINERS[k] && <span className="muted small">{FACTOR_EXPLAINERS[k].why}</span>}
                    </label>
                  ))}
                </>
              )}
              <FormError error={create.error} />
              <button disabled={create.busy}>{create.busy ? "Calculating…" : "Get quote"}</button>
            </form>
          )}
        </DataView>
      </Card>

      {selected.length > 1 && (
        <Card title="Comparison">
          <Table rows={selected} cols={[{ label: "Product", render: (q) => q.productName }, { label: "Coverages", render: (q) => q.inputs.coverageCodes.join(", ") }, { label: "Sum insured", render: (q) => money(q.inputs.sumInsured) }, { label: "Term", render: (q) => `${q.inputs.termMonths} mo` }, { label: "Premium", render: (q) => <strong>{money(q.totalPremium)}</strong> }]} />
        </Card>
      )}

      <Card title="Your quotes">
        <FormError error={convert.error} />
        <DataView q={quotes} empty={isEmpty}>
          {(p) => (
            <Table rows={p.items} cols={[
              { label: "Compare", render: (q) => <input type="checkbox" aria-label="compare" checked={compare.includes(q.id)} onChange={(e) => setCompare(e.target.checked ? [...compare, q.id] : compare.filter((x) => x !== q.id))} /> },
              { label: "Product", render: (q) => q.productName },
              { label: "Premium", render: (q) => money(q.totalPremium, q.currency) },
              { label: "Expires", render: (q) => date(q.expiresAt) },
              { label: "Status", render: (q) => <Status value={q.status} /> },
              { label: "", render: (q) => (q.status === "open" && user.role !== "admin" ? <button onClick={() => void convert.submit(q.id)}>Apply</button> : q.policyId ? <Link to={`/policies/${q.policyId}`}>Policy</Link> : null) },
            ]} />
          )}
        </DataView>
      </Card>
    </>
  );
}

// ------------------------------------------------------------------------------------------------ policies
export function Policies() {
  const [params] = useSearchParams();
  const [status, setStatus] = useState(params.get("status") ?? "");
  const q = useData(() => api<Page<Any>>(`/policies/v1/policies?limit=100${status ? `&status=${status}` : ""}`), [status]);
  return (
    <>
      <h1>Policies</h1>
      <Card actions={
        <select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {["draft", "under_review", "approved", "active", "rejected", "cancelled", "expired"].map((s) => <option key={s}>{s}</option>)}
        </select>
      }>
        <DataView q={q} empty={isEmpty}>
          {(p) => <div className="policy-grid">{p.items.map((r) => <PolicyCard key={r.id} p={r} />)}</div>}
        </DataView>
      </Card>
    </>
  );
}

export function PolicyDetail({ user }: { user: User }) {
  const { id } = useParams();
  const q = useData(() => api<Any>(`/policies/v1/policies/${id}`), [id]);
  const docs = useData(() => api<Page<Any>>(`/notifications/v1/documents?policyId=${id}`), [id]);
  const [reason, setReason] = useState("");
  const act = useSubmit((verb: string, body?: Any) => api(`/policies/v1/policies/${id}/${verb}`, { method: "POST", body }), q.reload);
  return (
    <DataView q={q}>
      {(p) => (
        <>
          <h1>{p.policyNumber} <Status value={p.status} /></h1>
          <div className="grid">
            <Card title="Coverage">
              <dl>
                <dt>Product</dt><dd>{p.productName}</dd>
                <dt>Sum insured</dt><dd>{money(p.sumInsured)}</dd>
                <dt>Premium</dt><dd>{money(p.premium)}</dd>
                <dt>Period</dt><dd>{date(p.startDate)} – {date(p.endDate)}</dd>
                <dt>Renewal date</dt><dd>{date(p.endDate)}</dd>
                <dt>Coverages</dt><dd>{p.coverages.map((c: Any) => c.name).join(", ")}</dd>
              </dl>
              {p.underwriting && <p className="muted">Underwriting: {p.underwriting.recommendation}{p.underwriting.reasons.length ? ` — ${p.underwriting.reasons.join("; ")}` : ""}</p>}
            </Card>
            <Card title="Documents">
              <DataView q={docs} empty={isEmpty}>
                {(d) => <ul>{d.items.map((doc) => <li key={doc.id}><a href={`/api/notifications/v1/documents/${doc.id}/content`}>{doc.filename}</a></li>)}</ul>}
              </DataView>
            </Card>
            <Card title="Actions">
              <FormError error={act.error} />
              <div className="actions">
                {p.status === "draft" && user.role !== "admin" && <button onClick={() => void act.submit("submit")}>Submit for underwriting</button>}
                {p.status === "under_review" && user.role === "admin" && <button onClick={() => void act.submit("approve")}>Approve</button>}
                {p.status === "approved" && <Link className="button" to="/billing">Pay to activate</Link>}
              </div>
              {(["under_review"].includes(p.status) && user.role === "admin") || ["draft", "under_review", "approved"].includes(p.status) || (p.status === "active" && user.role === "admin") ? (
                <form className="form inline" onSubmit={(e) => { e.preventDefault(); }}>
                  <input placeholder="Reason" value={reason} minLength={3} onChange={(e) => setReason(e.target.value)} />
                  {p.status === "under_review" && user.role === "admin" && <button type="button" className="secondary" onClick={() => void act.submit("reject", { reason })}>Reject</button>}
                  <button type="button" className="danger" onClick={() => void act.submit("cancel", { reason })}>Cancel policy</button>
                </form>
              ) : null}
            </Card>
          </div>
          <Card title="History">
            <Table rows={p.history} cols={[{ label: "When", render: (h: Any) => dateTime(h.at) }, { label: "From", render: (h: Any) => h.from ?? "—" }, { label: "To", render: (h: Any) => <Status value={h.to} /> }, { label: "Reason", render: (h: Any) => h.reason ?? "" }]} />
          </Card>
        </>
      )}
    </DataView>
  );
}

// ------------------------------------------------------------------------------------------------ claims
export function Claims({ user }: { user: User }) {
  const q = useData(() => api<Page<Any>>("/claims/v1/claims?limit=100"), []);
  const policies = useData(() => api<Page<Any>>("/policies/v1/policies?status=active&limit=100"), []);
  const [form, setForm] = useState<Any>({ policyId: "", type: "damage", incidentDate: "", description: "", amountClaimed: "" });
  const [files, setFiles] = useState<File[]>([]);
  // AC-AI-08: documents are only read by AI when this is ticked (off by default).
  const [aiConsent, setAiConsent] = useState(false);
  const create = useSubmit(async () => {
    if (files.length > MAX_EVIDENCE_FILES) throw new Error(`Attach at most ${MAX_EVIDENCE_FILES} files`);
    const documentIds: string[] = [];
    const policy = policies.data?.items.find((p) => p.id === form.policyId);
    for (const file of files) {
      const fd = new FormData();
      fd.append("clientId", policy?.clientId ?? "");
      if (aiConsent) fd.append("aiConsent", "true"); // fields must come before the file
      fd.append("file", file);
      documentIds.push((await upload<Any>("/notifications/v1/documents", fd)).id);
    }
    await api("/claims/v1/claims", { method: "POST", body: { ...form, amountClaimed: Math.round(Number(form.amountClaimed) * 100), documentIds } });
    setForm({ ...form, description: "", amountClaimed: "" });
    setFiles([]);
    setAiConsent(false);
  }, q.reload);

  return (
    <>
      <h1>Claims</h1>
      {user.role !== "admin" && (
        <p className="lede muted">Tell us what happened and attach your evidence. Small claims with clear documents can be approved within minutes.</p>
      )}
      {user.role !== "admin" && (
        <div className="claims-top">
          <ClaimsAssistant
            user={user}
            onDraft={(d) =>
              setForm({
                ...form,
                ...(d.policyId ? { policyId: d.policyId } : {}),
                ...(d.type ? { type: d.type } : {}),
                ...(d.incidentDate ? { incidentDate: d.incidentDate } : {}),
                ...(d.description ? { description: d.description } : {}),
                ...(d.amountClaimed ? { amountClaimed: (d.amountClaimed / 100).toFixed(2) } : {}),
              })
            }
          />
          <Card title="Submit a claim">
            <DataView q={policies} empty={isEmpty}>
              {(p) => (
                <form className="form claim-form" onSubmit={(e) => { e.preventDefault(); void create.submit(); }}>
                  <div className="row2">
                    <label>Policy
                      <select required value={form.policyId} onChange={(e) => setForm({ ...form, policyId: e.target.value })}>
                        <option value="">Select an active policy…</option>
                        {p.items.map((x) => <option key={x.id} value={x.id}>{x.policyNumber} — {x.productName}</option>)}
                      </select>
                    </label>
                    <label>Type
                      <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
                        {CLAIM_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
                      </select>
                    </label>
                  </div>
                  <div className="row2">
                    <label>Incident date<input type="date" required max={today()} value={form.incidentDate} onChange={(e) => setForm({ ...form, incidentDate: e.target.value })} /></label>
                    <label>Amount claimed (₹)<input type="number" min="0.01" step="0.01" required inputMode="decimal" placeholder="e.g. 12000" value={form.amountClaimed} onChange={(e) => setForm({ ...form, amountClaimed: e.target.value })} /></label>
                  </div>
                  <label>What happened?<textarea required minLength={10} maxLength={4000} rows={4} placeholder="When and where it happened, what was damaged, lost or injured, and how much it costs to put right." value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
                  <EvidencePicker files={files} onFiles={setFiles} consent={aiConsent} onConsent={setAiConsent} role={user.role} />
                  <FormError error={create.error} />
                  <button disabled={create.busy}>{create.busy ? (files.length ? "Uploading evidence…" : "Submitting…") : "Submit claim"}</button>
                </form>
              )}
            </DataView>
          </Card>
        </div>
      )}
      <Card title={user.role === "client" ? "Your claims" : "All claims"}>
        <DataView q={q} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "Claim", render: (r) => <Link className="nowrap" to={`/claims/${r.id}`}>{r.claimNumber}</Link> }, { label: "Type", render: (r) => label(r.type) }, { label: "Amount", render: (r) => <span className="nowrap">{money(r.amountClaimed)}</span> }, { label: "Filed", render: (r) => <span className="nowrap">{date(r.createdAt)}</span> }, { label: "Progress", render: (r) => <ClaimProgress status={r.status} compact /> }, { label: "Status", render: (r) => <Status value={r.status} /> }]} />}
        </DataView>
      </Card>
    </>
  );
}

const MAX_EVIDENCE_FILES = 5;
const CLAIM_TYPES = ["damage", "theft", "liability", "medical", "other"];
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const fileSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Evidence files plus the AC-AI-08 consent box (unticked by default). */
function EvidencePicker({ files, onFiles, consent, onConsent, role }: { files: File[]; onFiles: (f: File[]) => void; consent: boolean; onConsent: (v: boolean) => void; role: string }) {
  const add = (list: FileList | null) => onFiles([...files, ...Array.from(list ?? [])].slice(0, MAX_EVIDENCE_FILES));
  return (
    <div className="evidence">
      <label className="dropzone">
        <input type="file" multiple accept="application/pdf,image/png,image/jpeg" onChange={(e) => { add(e.target.files); e.target.value = ""; }} />
        <ClaimIcon />
        <span><strong>Add evidence</strong>: bills, medical or police reports, repair estimates, photos</span>
        <span className="muted small">PDF, PNG or JPEG · up to 5 MB each · {files.length}/{MAX_EVIDENCE_FILES} added</span>
      </label>
      {files.length > 0 && (
        <ul className="file-list">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`}>
              <span className="file-name">{f.name}</span>
              <span className="muted small">{fileSize(f.size)}</span>
              <button type="button" className="link small" aria-label={`Remove ${f.name}`} onClick={() => onFiles(files.filter((_, j) => j !== i))}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <div className={`consent ${consent ? "on" : ""}`}>
          <label className="check">
            <input type="checkbox" checked={consent} onChange={(e) => onConsent(e.target.checked)} />
            <span>
              <strong>{role === "agent" ? "The client has agreed that AI may read these documents to speed up the claim" : "Allow AI to read these documents to speed up my claim"}</strong>
              <span className="muted small block">An AI model reads them so a small claim with clear evidence can be approved straight away. It never sees the date of birth, address or phone number. Leave this unticked and an assessor reviews them instead.</span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}

const DOC_STATUS: Record<string, string> = { analysed: "Read by AI", pending: "Being read…", unreadable: "Could not be read", not_analysed: "Not read by AI" };

/** The claim's evidence with each file's name and whether the AI read it (AC-AI-08). */
function EvidenceList({ ids }: { ids: string[] }) {
  const docs = useData(() => Promise.all(ids.map((id) => api<Any>(`/notifications/v1/documents/${id}`).catch(() => ({ id, filename: "Document", analysisStatus: null })))), [ids.join(",")]);
  if (!ids.length) return <span className="muted">None attached</span>;
  const items: Any[] = docs.data ?? ids.map((id) => ({ id, filename: "Loading…", analysisStatus: null }));
  return (
    <ul className="doc-list">
      {items.map((d) => (
        <li key={d.id}>
          <a href={`/api/notifications/v1/documents/${d.id}/content`}>{d.filename}</a>
          {d.analysisStatus && <span className={`pill ${d.analysisStatus === "analysed" ? "ok" : ""}`}>{DOC_STATUS[d.analysisStatus] ?? label(d.analysisStatus)}</span>}
        </li>
      ))}
    </ul>
  );
}

/** The history entry where the system approved the claim (AC-CLM-05), unless an admin reopened it since. */
const autoApproval = (c: Any): Any | undefined => {
  const h = c.history as Any[];
  if (c.status === "submitted" || c.status === "under_review") return undefined;
  if (h.some((x) => x.kind === "status" && x.from === "approved" && x.to === "under_review")) return undefined;
  return h.find((x) => x.kind === "status" && x.to === "approved" && x.actorId === "auto-approval");
};

const ACTION_LABELS: Record<string, string> = { under_review: "Start review", approved: "Approve", rejected: "Reject", paid: "Mark as paid" };
const actorName = (h: Any) => (h.actorId === "auto-approval" ? "automatic approval" : (h.actorRole as string));

export function ClaimDetail({ user }: { user: User }) {
  const { id } = useParams();
  const q = useData(() => api<Any>(`/claims/v1/claims/${id}`), [id]);
  const [note, setNote] = useState("");
  const [decision, setDecision] = useState<Any>({ reason: "", approvedAmount: "", payoutReference: "" });
  const addNote = useSubmit(() => api(`/claims/v1/claims/${id}/notes`, { method: "POST", body: { text: note } }).then(() => setNote("")), q.reload);
  const transition = useSubmit((to: string) => {
    const body: Any = { to };
    if (to === "rejected" || to === "under_review") body.reason = decision.reason || undefined;
    if (to === "approved") body.approvedAmount = Math.round(Number(decision.approvedAmount) * 100);
    if (to === "paid") body.payoutReference = decision.payoutReference;
    return api(`/claims/v1/claims/${id}/transitions`, { method: "POST", body });
  }, q.reload);
  // An approved, unpaid claim can be reopened (back to under review) with a reason, e.g. a wrong automatic approval.
  const next: Record<string, string[]> = { submitted: ["under_review"], under_review: ["approved", "rejected"], approved: ["paid", "under_review"] };
  const staff = user.role !== "client";
  return (
    <DataView q={q}>
      {(c) => {
        const auto = autoApproval(c);
        return (
          <>
            <Link to="/claims" className="back-link">← All claims</Link>
            <div className="detail-head">
              <h1>{c.claimNumber} <Status value={c.status} /> {auto && <span className="badge approved">Auto-approved by system</span>}</h1>
              <p className="muted">{label(c.type)} · {money(c.amountClaimed)} claimed · filed {date(c.createdAt)}</p>
            </div>
            {auto && (
              <div className="notice ok" role="status">
                <CheckIcon />
                <div>
                  <strong>Approved automatically on {dateTime(auto.at)}</strong>
                  <div className="small">
                    The evidence was read and checked, and both the AI and the standard checks agreed.{" "}
                    {user.role === "admin" ? "Pay it, or reopen it with a reason if something looks wrong." : c.status === "paid" ? "The payout has been made." : "An assessor will arrange payment."}
                  </div>
                </div>
              </div>
            )}
            <ClaimProgress status={c.status} />
            <div className={`detail-grid${staff ? "" : " single"}`}>
              <div className="detail-main">
                <Card title="Details">
                  <dl className="facts">
                    <dt>Type</dt><dd>{label(c.type)}</dd>
                    <dt>Incident date</dt><dd>{date(c.incidentDate)}</dd>
                    <dt>Claimed</dt><dd>{money(c.amountClaimed)}</dd>
                    <dt>Approved</dt><dd>{c.approvedAmount ? <strong>{money(c.approvedAmount)}</strong> : "—"}</dd>
                    {c.payoutReference && <><dt>Payout reference</dt><dd>{c.payoutReference}</dd></>}
                    <dt>Evidence</dt><dd><EvidenceList ids={c.documentIds} /></dd>
                  </dl>
                  <h3 className="subhead">What happened</h3>
                  <p className="description">{String(c.description).trim()}</p>
                </Card>
                {user.role === "admin" && <AIReviewPanel claimId={c.id} />}
              </div>
              {staff && (
                <aside className="detail-side">
                  {user.role === "admin" && next[c.status] && (
                    <Card title="Decision">
                      <form className="form" onSubmit={(e) => e.preventDefault()}>
                        {c.status === "submitted" && <p className="muted small">Start the review to approve or reject this claim.</p>}
                        {c.status === "under_review" && <label>Approved amount (₹)<input type="number" step="0.01" placeholder={String(c.amountClaimed / 100)} value={decision.approvedAmount} onChange={(e) => setDecision({ ...decision, approvedAmount: e.target.value })} /></label>}
                        {c.status === "under_review" && <label>Reason (needed to reject)<input value={decision.reason} onChange={(e) => setDecision({ ...decision, reason: e.target.value })} /></label>}
                        {c.status === "approved" && <label>Payout reference<input placeholder="e.g. NEFT-0001" value={decision.payoutReference} onChange={(e) => setDecision({ ...decision, payoutReference: e.target.value })} /></label>}
                        {c.status === "approved" && <label>Reason (needed to reopen)<input value={decision.reason} onChange={(e) => setDecision({ ...decision, reason: e.target.value })} /></label>}
                        <FormError error={transition.error} />
                        <div className="actions">
                          {next[c.status]!.map((to) => {
                            const reopen = c.status === "approved" && to === "under_review";
                            return (
                              <button key={to} type="button" disabled={transition.busy} className={to === "rejected" ? "danger" : reopen ? "secondary" : ""} onClick={() => void transition.submit(to)}>
                                {reopen ? "Reopen" : ACTION_LABELS[to] ?? label(to)}
                              </button>
                            );
                          })}
                        </div>
                      </form>
                    </Card>
                  )}
                  <Card title="Add a status note">
                    <form className="form" onSubmit={(e) => { e.preventDefault(); void addNote.submit(); }}>
                      <textarea required rows={3} placeholder="Shown to the client in the timeline" value={note} onChange={(e) => setNote(e.target.value)} />
                      <FormError error={addNote.error} />
                      <button className="secondary" disabled={addNote.busy}>Add note</button>
                    </form>
                  </Card>
                </aside>
              )}
            </div>
            <Card title="Timeline">
              <ol className="timeline-list">
                {[...(c.history as Any[])].reverse().map((h, i) => (
                  <li key={i} className={h.actorId === "auto-approval" ? "auto" : ""}>
                    <div className="tl-head">
                      {h.kind === "status" ? <Status value={h.to} /> : <span className="badge">{label(h.kind)}</span>}
                      <span className="small">by {actorName(h)}</span>
                      <span className="muted small tl-when">{dateTime(h.at)}</span>
                    </div>
                    {h.text && <p className="small tl-text">{h.text}</p>}
                  </li>
                ))}
              </ol>
            </Card>
          </>
        );
      }}
    </DataView>
  );
}

// ------------------------------------------------------------------------------------------------ billing
export function Billing({ user }: { user: User }) {
  const invoices = useData(() => api<Page<Any>>("/payments/v1/invoices?limit=100"), []);
  const payments = useData(() => api<Page<Any>>("/payments/v1/payments?limit=100"), []);
  const [token, setToken] = useState("tok_visa_4242");
  const pay = useSubmit(
    (invoiceId: string) => api("/payments/v1/payments", { method: "POST", body: { invoiceId, paymentMethodToken: token }, idempotencyKey: `pay-${invoiceId}-${crypto.randomUUID()}` }),
    () => { invoices.reload(); payments.reload(); },
  );
  return (
    <>
      <h1>Billing</h1>
      <Card title="Invoices" actions={user.role !== "admin" && (
        <label className="inline">Test card
          <select value={token} onChange={(e) => setToken(e.target.value)}>
            <option value="tok_visa_4242">Visa •••• 4242 (succeeds)</option>
            <option value="tok_fail_0002">Card •••• 0002 (declined)</option>
          </select>
        </label>
      )}>
        <FormError error={pay.error} />
        <DataView q={invoices} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "Invoice", render: (r) => r.invoiceNumber }, { label: "Policy", render: (r) => <Link to={`/policies/${r.policyId}`}>{r.policyNumber}</Link> }, { label: "Amount", render: (r) => money(r.amount) }, { label: "Due", render: (r) => date(r.dueDate) }, { label: "Status", render: (r) => <Status value={r.status} /> }, { label: "", render: (r) => (r.status === "open" && user.role !== "admin" ? <button disabled={pay.busy} onClick={() => void pay.submit(r.id)}>Pay</button> : null) }]} />}
        </DataView>
      </Card>
      <Card title="Payment history">
        <DataView q={payments} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "Date", render: (r) => date(r.createdAt) }, { label: "Amount", render: (r) => money(r.amount) }, { label: "Method", render: (r) => r.method }, { label: "Status", render: (r) => <Status value={r.status} /> }, { label: "Note", render: (r) => r.failureMessage ?? (r.refundedAmount ? `refunded ${money(r.refundedAmount)}` : "") }]} />}
        </DataView>
      </Card>
    </>
  );
}

// ------------------------------------------------------------------------------------------------ notifications & profile
export function Notifications() {
  const q = useData(() => api<Page<Any>>("/notifications/v1/notifications?limit=50"), []);
  const prefs = useData(() => api<Any>("/notifications/v1/notification-preferences"), []);
  const read = useSubmit((id: string) => api(`/notifications/v1/notifications/${id}/read`, { method: "POST" }), q.reload);
  const save = useSubmit((p: Any) => { const { operationId: _o, ...body } = p; return api("/notifications/v1/notification-preferences", { method: "PUT", body }); }, prefs.reload);
  return (
    <>
      <h1>Notifications</h1>
      <Card title="Inbox">
        <DataView q={q} empty={isEmpty}>
          {(p) => (
            <ul className="inbox">
              {p.items.map((n) => (
                <li key={n.id} className={n.read ? "read" : ""}>
                  <strong>{n.title}</strong> <span className="muted small">{dateTime(n.createdAt)}</span>
                  <div>{n.body}</div>
                  {!n.read && <button className="link" onClick={() => void read.submit(n.id)}>Mark as read</button>}
                </li>
              ))}
            </ul>
          )}
        </DataView>
      </Card>
      <Card title="Preferences">
        <DataView q={prefs}>
          {(p) => (
            <Table rows={Object.keys(p)} cols={[
              { label: "Category", render: (k) => k },
              ...(["in_app", "email"] as const).map((ch) => ({ label: ch === "in_app" ? "In-app" : "Email", render: (k: string) => <input type="checkbox" aria-label={`${k} ${ch}`} checked={p[k][ch]} onChange={(e) => void save.submit({ ...p, [k]: { ...p[k], [ch]: e.target.checked } })} /> })),
            ]} />
          )}
        </DataView>
        <FormError error={save.error} />
      </Card>
    </>
  );
}

export function Profile({ user }: { user: User }) {
  const q = useData(() => api<Any>(`/customers/v1/customers/${user.id}`), [user.id]);
  return <DataView q={q}>{(c) => <ProfileForm customer={c} onSaved={q.reload} />}</DataView>;
}

export function ProfileForm({ customer, onSaved }: { customer: Any; onSaved: () => void }) {
  const [f, setF] = useState<Any>({ fullName: customer.fullName, dateOfBirth: customer.dateOfBirth ?? "", phone: customer.phone ?? "", ...(customer.address ?? { line1: "", city: "", postalCode: "", country: "US" }) });
  const save = useSubmit(
    () => api(`/customers/v1/customers/${customer.id}`, { method: "PUT", body: { fullName: f.fullName, dateOfBirth: f.dateOfBirth || null, phone: f.phone || null, address: f.line1 ? { line1: f.line1, city: f.city, postalCode: f.postalCode, country: f.country } : null } }),
    onSaved,
  );
  const field = (k: string, label: string, type = "text") => <label>{label}<input type={type} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></label>;
  return (
    <>
      <h1>{customer.fullName} {customer.profileComplete ? <Status value="complete" /> : <Status value="incomplete" />}</h1>
      <Card title="Personal information">
        <form className="form" onSubmit={(e) => { e.preventDefault(); void save.submit(); }}>
          {field("fullName", "Full name")}
          {field("dateOfBirth", "Date of birth", "date")}
          {field("phone", "Phone", "tel")}
          {field("line1", "Address")}
          {field("city", "City")}
          {field("postalCode", "Postal code")}
          {field("country", "Country (ISO code)")}
          <FormError error={save.error} />
          <button disabled={save.busy}>Save</button>
        </form>
      </Card>
    </>
  );
}

// ------------------------------------------------------------------------------------------------ agent
export function MyClients() {
  const q = useData(() => api<Page<Any>>("/customers/v1/customers?limit=100"), []);
  return (
    <>
      <h1>My clients</h1>
      <Card>
        <DataView q={q} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "Name", render: (c) => <Link to={`/clients/${c.id}`}>{c.fullName}</Link> }, { label: "Email", render: (c) => c.email }, { label: "Phone", render: (c) => c.phone ?? "—" }, { label: "Profile", render: (c) => <Status value={c.profileComplete ? "complete" : "incomplete"} /> }]} />}
        </DataView>
      </Card>
    </>
  );
}

export function ClientProfile() {
  const { id } = useParams();
  const q = useData(() => api<Any>(`/customers/v1/customers/${id}`), [id]);
  return <DataView q={q}>{(c) => <ProfileForm customer={c} onSaved={q.reload} />}</DataView>;
}
