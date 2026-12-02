import { Link } from "react-router-dom";
import { api, date, money, type Page, type User } from "../api.ts";
import { SLUG_BY_CODE } from "../content.ts";
import { ArrowIcon, BellIcon, CardIcon, ClaimIcon, PRODUCT_ICON, QuoteIcon, ShieldIcon, SparkIcon, UsersIcon } from "../icons.tsx";
import { Card, DataView, Status, useData } from "../ui.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = Record<string, any>;

const CLAIM_STAGES = ["submitted", "under_review", "decision", "paid"] as const;

/** Claim progress tracker: submitted → under review → decision → paid (rejected ends at decision). */
export function ClaimProgress({ status, compact = false }: { status: string; compact?: boolean }) {
  const stage = status === "approved" || status === "rejected" ? "decision" : status;
  const idx = CLAIM_STAGES.indexOf(stage as (typeof CLAIM_STAGES)[number]);
  const labels: Record<string, string> = { submitted: "Submitted", under_review: "In review", decision: status === "rejected" ? "Declined" : "Approved", paid: "Paid" };
  return (
    <ol className={`progress${compact ? " compact" : ""}${status === "rejected" ? " rejected" : ""}`} aria-label={`Claim progress: ${status.replace("_", " ")}`}>
      {CLAIM_STAGES.map((s, i) => (
        <li key={s} className={i < idx ? "done" : i === idx ? "current" : ""} aria-current={i === idx ? "step" : undefined}>
          <span className="pip" />
          {!compact && <span className="lbl">{s === "decision" && idx < 2 ? "Decision" : labels[s]}</span>}
        </li>
      ))}
    </ol>
  );
}

function daysUntil(iso?: string | null) {
  if (!iso) return null;
  return Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);
}

function Stat({ icon, label, value, hint, to }: { icon: React.ReactNode; label: string; value: string; hint?: string; to: string }) {
  return (
    <Link to={to} className="stat">
      <span className="icon-badge">{icon}</span>
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {hint && <span className="muted small">{hint}</span>}
    </Link>
  );
}

export function PolicyCard({ p }: { p: Any }) {
  const slug = SLUG_BY_CODE[p.productCode] ?? (/(auto|car)/i.test(p.productName) ? "auto" : /life/i.test(p.productName) ? "life" : "home");
  const Icon = PRODUCT_ICON[slug];
  const left = daysUntil(p.endDate);
  return (
    <Link to={`/policies/${p.id}`} className="policy-card">
      <div className="row-between">
        <span className="icon-badge"><Icon size={22} /></span>
        <Status value={p.status} />
      </div>
      <h3>{p.productName}</h3>
      <div className="muted small">{p.policyNumber}</div>
      <div className="cover-amount">{money(p.sumInsured)} <span className="muted small">cover</span></div>
      <div className="chips static">{p.coverages.map((c: Any) => <span key={c.code} className="chip on">{c.name}</span>)}</div>
      <div className="muted small">
        {p.status === "active" && left !== null ? (left > 0 ? `Renews in ${left} days (${date(p.endDate)})` : "Renewal due") : p.status === "approved" ? "Approved: pay to activate" : `Premium ${money(p.premium)}`}
      </div>
    </Link>
  );
}

export function Dashboard({ user }: { user: User }) {
  const policies = useData(() => api<Page<Any>>("/policies/v1/policies?limit=100"), []);
  const claims = useData(() => api<Page<Any>>("/claims/v1/claims?limit=100"), []);
  const invoices = useData(() => api<Page<Any>>("/payments/v1/invoices?status=open&limit=100&sort=dueDate:asc"), []);
  const notes = useData(() => api<Page<Any>>("/notifications/v1/notifications?unread=true&limit=5"), []);

  const active = policies.data?.items.filter((p) => p.status === "active") ?? [];
  const openClaims = claims.data?.items.filter((c) => !["paid", "rejected"].includes(c.status)) ?? [];
  const nextInvoice = invoices.data?.items[0];
  const review = policies.data?.items.filter((p) => p.status === "under_review") ?? [];
  const firstName = user.name.split(" ")[0];

  return (
    <>
      <section className="welcome">
        <div>
          <div className="kicker">{user.role === "client" ? "Your cover" : user.role === "agent" ? "Your book" : "Operations"}</div>
          <h1 className="display">Hello, {firstName}.</h1>
          <p className="muted">
            {user.role === "client" && (active.length ? `You have ${active.length} active ${active.length === 1 ? "policy" : "policies"} protecting ${money(active.reduce((s, p) => s + p.sumInsured, 0))}.` : "You don't have an active policy yet. Get a quote in under a minute.")}
            {user.role === "agent" && "Here's what's happening across your assigned clients."}
            {user.role === "admin" && "Here's what needs a decision today."}
          </p>
        </div>
        <div className="actions">
          {user.role !== "admin" && <Link className="button" to="/quotes"><QuoteIcon size={18} /> New quote</Link>}
          {user.role !== "admin" && <Link className="button ghost" to="/claims"><ClaimIcon size={18} /> Start a claim</Link>}
          {user.role === "admin" && <Link className="button" to="/policies?status=under_review">Review applications</Link>}
        </div>
      </section>

      <div className="stats">
        {user.role === "admin" ? (
          <>
            <Stat to="/policies" icon={<ShieldIcon size={20} />} label="Awaiting underwriting" value={String(review.length)} hint="applications to approve or decline" />
            <Stat to="/claims" icon={<ClaimIcon size={20} />} label="Open claims" value={String(openClaims.length)} hint={`${openClaims.filter((c) => c.status === "submitted").length} not yet in review`} />
            <Stat to="/policies" icon={<ShieldIcon size={20} />} label="Active policies" value={String(active.length)} hint={money(active.reduce((s, p) => s + p.sumInsured, 0)) + " total cover"} />
            <Stat to="/billing" icon={<CardIcon size={20} />} label="Unpaid invoices" value={String(invoices.data?.page.total ?? 0)} />
          </>
        ) : (
          <>
            <Stat to="/policies" icon={<ShieldIcon size={20} />} label="Active cover" value={money(active.reduce((s, p) => s + p.sumInsured, 0))} hint={`${active.length} active ${active.length === 1 ? "policy" : "policies"}`} />
            <Stat to="/billing" icon={<CardIcon size={20} />} label="Next payment" value={nextInvoice ? money(nextInvoice.amount) : "Nothing due"} hint={nextInvoice ? `Due ${date(nextInvoice.dueDate)}` : undefined} />
            <Stat to="/claims" icon={<ClaimIcon size={20} />} label="Open claims" value={String(openClaims.length)} />
            <Stat to="/notifications" icon={<BellIcon size={20} />} label="Unread messages" value={String(notes.data?.page.total ?? 0)} />
            {user.role === "agent" && <Stat to="/clients" icon={<UsersIcon size={20} />} label="Applications in review" value={String(review.length)} />}
          </>
        )}
      </div>

      <div className="dash-grid">
        <Card title={user.role === "client" ? "Your policies" : "Recent policies"} actions={<Link to="/policies" className="more">All <ArrowIcon size={14} /></Link>}>
          <DataView q={policies} empty={(p) => p.items.length === 0}>
            {(p) => <div className="policy-grid">{p.items.slice(0, 4).map((x) => <PolicyCard key={x.id} p={x} />)}</div>}
          </DataView>
        </Card>
        <Card title="Claims in progress" actions={<Link to="/claims" className="more">All <ArrowIcon size={14} /></Link>}>
          <DataView q={claims} empty={() => openClaims.length === 0}>
            {() => (
              <ul className="claim-list">
                {openClaims.slice(0, 5).map((c) => (
                  <li key={c.id}>
                    <Link to={`/claims/${c.id}`} className="row-between">
                      <span><strong>{c.claimNumber}</strong> <span className="muted small">{c.type} · {money(c.amountClaimed)}</span></span>
                      <Status value={c.status} />
                    </Link>
                    <ClaimProgress status={c.status} compact />
                  </li>
                ))}
              </ul>
            )}
          </DataView>
          {user.role !== "admin" && (
            <p className="hint"><SparkIcon size={16} /> The <Link to="/claims">claims assistant</Link> can help you prepare a new claim.</p>
          )}
        </Card>
      </div>
    </>
  );
}
