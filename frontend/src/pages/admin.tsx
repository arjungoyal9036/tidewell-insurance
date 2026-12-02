import { useState } from "react";
import { api, date, money, type Page } from "../api.ts";
import { Card, DataView, FormError, Status, Table, useData, useSubmit } from "../ui.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = Record<string, any>;
const isEmpty = (p: Page<unknown>) => p.items.length === 0;

export function Users() {
  const [role, setRole] = useState("");
  const users = useData(() => api<Page<Any>>(`/identity/v1/users?limit=100${role ? `&role=${role}` : ""}`), [role]);
  const agents = useData(() => api<Page<Any>>("/identity/v1/users?role=agent&status=active&limit=100"), []);
  const [form, setForm] = useState({ email: "", displayName: "", role: "agent", password: "" });
  const create = useSubmit(() => api("/identity/v1/users", { method: "POST", body: form }).then(() => setForm({ ...form, email: "", displayName: "", password: "" })), users.reload);
  const act = useSubmit((path: string, method: string, body: Any) => api(path, { method, body }), users.reload);
  return (
    <>
      <h1>Users & access</h1>
      <Card title="Create user">
        <form className="form inline" onSubmit={(e) => { e.preventDefault(); void create.submit(); }}>
          <input placeholder="Email" type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <input placeholder="Display name" required value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>{["client", "agent", "admin"].map((r) => <option key={r}>{r}</option>)}</select>
          <input placeholder="Initial password (12+ chars)" type="password" required minLength={12} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          <button disabled={create.busy}>Create</button>
        </form>
        <FormError error={create.error} />
      </Card>
      <Card title="Users" actions={<select aria-label="Filter by role" value={role} onChange={(e) => setRole(e.target.value)}><option value="">All roles</option>{["client", "agent", "admin"].map((r) => <option key={r}>{r}</option>)}</select>}>
        <FormError error={act.error} />
        <DataView q={users} empty={isEmpty}>
          {(p) => (
            <Table rows={p.items} cols={[
              { label: "Name", render: (u) => u.displayName },
              { label: "Email", render: (u) => u.email },
              { label: "Role", render: (u) => u.role },
              { label: "Status", render: (u) => <Status value={u.status} /> },
              { label: "Agent", render: (u) => u.role === "client" ? (
                <select aria-label="Assigned agent" value={u.assignedAgentId ?? ""} onChange={(e) => void act.submit(`/identity/v1/clients/${u.id}/agent`, "PUT", { agentId: e.target.value || null })}>
                  <option value="">Unassigned</option>
                  {agents.data?.items.map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}
                </select>
              ) : "—" },
              { label: "", render: (u) => u.status === "deactivated" ? null : (
                <div className="actions">
                  {u.status === "active"
                    ? <button className="secondary" onClick={() => void act.submit(`/identity/v1/users/${u.id}/status`, "PATCH", { status: "suspended", reason: "Suspended by admin" })}>Suspend</button>
                    : <button className="secondary" onClick={() => void act.submit(`/identity/v1/users/${u.id}/status`, "PATCH", { status: "active", reason: "Reinstated by admin" })}>Reactivate</button>}
                  <button className="danger" onClick={() => void act.submit(`/identity/v1/users/${u.id}/status`, "PATCH", { status: "deactivated", reason: "Deactivated by admin" })}>Deactivate</button>
                </div>
              ) },
            ]} />
          )}
        </DataView>
      </Card>
    </>
  );
}

export function Products() {
  const q = useData(() => api<Page<Any>>("/customers/v1/products?limit=100"), []);
  const setStatus = useSubmit((id: string, status: string) => api(`/customers/v1/products/${id}/status`, { method: "PATCH", body: { status } }), q.reload);
  return (
    <>
      <h1>Products</h1>
      <Card>
        <FormError error={setStatus.error} />
        <DataView q={q} empty={isEmpty}>
          {(p) => (
            <Table rows={p.items} cols={[
              { label: "Product", render: (r) => <><strong>{r.name}</strong><div className="muted small">{r.code} · v{r.version}</div></> },
              { label: "Coverages", render: (r) => r.coverages.map((c: Any) => c.name).join(", ") },
              { label: "Sum insured", render: (r) => `${money(r.bounds.minSumInsured)} – ${money(r.bounds.maxSumInsured)}` },
              { label: "Base rate", render: (r) => `${r.pricing.baseRatePerThousand} / 1000` },
              { label: "Status", render: (r) => <Status value={r.status} /> },
              { label: "", render: (r) => r.status === "active" ? <button className="secondary" onClick={() => void setStatus.submit(r.id, "retired")}>Retire</button> : <button onClick={() => void setStatus.submit(r.id, "active")}>Activate</button> },
            ]} />
          )}
        </DataView>
      </Card>
    </>
  );
}

export function Underwriting() {
  const q = useData(() => api<Any>("/policies/v1/underwriting-rules"), []);
  const [draft, setDraft] = useState("");
  const save = useSubmit(() => api("/policies/v1/underwriting-rules", { method: "PUT", body: JSON.parse(draft) }), q.reload);
  return (
    <>
      <h1>Underwriting rules</h1>
      <Card>
        <DataView q={q}>
          {(rules) => (
            <form className="form" onSubmit={(e) => { e.preventDefault(); void save.submit(); }}>
              <textarea rows={8} className="mono" value={draft || JSON.stringify(rules, null, 2)} onChange={(e) => setDraft(e.target.value)} />
              <FormError error={save.error} />
              <button disabled={!draft}>Save rules</button>
            </form>
          )}
        </DataView>
      </Card>
    </>
  );
}

export function Audit() {
  const [outcome, setOutcome] = useState("");
  const q = useData(() => api<Page<Any>>(`/admin/audit-logs?limit=100${outcome ? `&outcome=${outcome}` : ""}`), [outcome]);
  const sec = useData(() => api<Page<Any>>("/identity/v1/security-events?limit=50"), []);
  return (
    <>
      <h1>Audit & security</h1>
      <Card title="Audit log (all services)" actions={<select aria-label="Outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">All outcomes</option><option>success</option><option>denied</option></select>}>
        <DataView q={q} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "When", render: (a) => new Date(a.occurredAt).toLocaleString() }, { label: "Service", render: (a) => a.service }, { label: "Actor", render: (a) => `${a.actorRole} ${a.actorId.slice(0, 8)}` }, { label: "Action", render: (a) => a.action }, { label: "Resource", render: (a) => `${a.resourceType} ${a.resourceId?.slice(0, 8) ?? ""}` }, { label: "Outcome", render: (a) => <Status value={a.outcome} /> }]} />}
        </DataView>
      </Card>
      <Card title="Security events">
        <DataView q={sec} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "When", render: (s) => new Date(s.occurredAt).toLocaleString() }, { label: "Type", render: (s) => s.type }, { label: "Email", render: (s) => s.email ?? "—" }, { label: "IP", render: (s) => s.ip ?? "—" }]} />}
        </DataView>
      </Card>
    </>
  );
}

export function Settings() {
  const settings = useData(() => api<Any>("/notifications/v1/settings"), []);
  const templates = useData(() => api<{ items: Any[] }>("/notifications/v1/templates"), []);
  const deliveries = useData(() => api<Page<Any>>("/notifications/v1/deliveries?limit=20"), []);
  const save = useSubmit((body: Any) => api("/notifications/v1/settings", { method: "PUT", body }), settings.reload);
  const toggleTpl = useSubmit((t: Any) => api(`/notifications/v1/templates/${t.key}`, { method: "PUT", body: { subject: t.subject, body: t.body, enabled: !t.enabled } }), templates.reload);
  return (
    <>
      <h1>Notification settings</h1>
      <Card title="Email">
        <DataView q={settings}>
          {(s) => (
            <label className="check">
              <input type="checkbox" checked={s.emailEnabled} onChange={(e) => void save.submit({ emailEnabled: e.target.checked, fromAddress: s.fromAddress })} />
              Send email notifications (from {s.fromAddress})
            </label>
          )}
        </DataView>
        <FormError error={save.error} />
      </Card>
      <Card title="Templates">
        <DataView q={templates} empty={(t) => t.items.length === 0}>
          {(t) => <Table rows={t.items} cols={[{ label: "Event", render: (r) => r.key }, { label: "Subject", render: (r) => r.subject }, { label: "Enabled", render: (r) => <input type="checkbox" aria-label={`${r.key} enabled`} checked={r.enabled} onChange={() => void toggleTpl.submit(r)} /> }]} />}
        </DataView>
      </Card>
      <Card title="Recent deliveries">
        <DataView q={deliveries} empty={isEmpty}>
          {(p) => <Table rows={p.items} cols={[{ label: "When", render: (d) => date(d.createdAt) }, { label: "Channel", render: (d) => d.channel }, { label: "Recipient", render: (d) => d.recipient ?? d.userId.slice(0, 8) }, { label: "Status", render: (d) => <Status value={d.status} /> }]} />}
        </DataView>
      </Card>
    </>
  );
}
