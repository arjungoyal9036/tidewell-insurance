import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError, type Problem } from "./api.ts";

/** Fetch hook with explicit loading/error states and a reload function. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [state, setState] = useState<{ loading: boolean; data?: T; error?: Problem }>({ loading: true });
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    load()
      .then((data) => setState({ loading: false, data }))
      .catch((e: unknown) => setState({ loading: false, error: e instanceof ApiError ? e.problem : { status: 0, code: "NETWORK", detail: "Network error" } }));
  }, deps);
  useEffect(reload, [reload]);
  return { ...state, reload };
}

export function ErrorState({ error }: { error: Problem }) {
  if (error.status === 401 || error.status === 403) return <PermissionDenied />;
  return (
    <div className="state error" role="alert">
      <strong>Something went wrong.</strong> {error.detail}
      {error.correlationId && <div className="muted small">Reference: {error.correlationId}</div>}
    </div>
  );
}

export function PermissionDenied() {
  return (
    <div className="state denied" role="alert">
      <strong>Permission denied.</strong> You don't have access to this page or resource.
    </div>
  );
}

/** Renders loading, error/permission-denied, empty, or content (AC-UI-01). */
export function DataView<T>({ q, empty, children }: { q: { loading: boolean; data?: T; error?: Problem }; empty?: (d: T) => boolean; children: (d: T) => ReactNode }) {
  if (q.loading && q.data === undefined) return <div className="state loading" aria-busy="true">Loading…</div>;
  if (q.error) return <ErrorState error={q.error} />;
  if (q.data === undefined) return null;
  if (empty?.(q.data)) return <div className="state empty">Nothing here yet.</div>;
  return <>{children(q.data)}</>;
}

/** Form submission helper surfacing field-level validation errors from problem+json. */
export function useSubmit<A extends unknown[]>(fn: (...args: A) => Promise<unknown>, onDone?: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem>();
  const submit = async (...args: A) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn(...args);
      onDone?.();
    } catch (e) {
      setError(e instanceof ApiError ? e.problem : { status: 0, code: "NETWORK", detail: String(e) });
    } finally {
      setBusy(false);
    }
  };
  return { submit, busy, error };
}

export function FormError({ error }: { error?: Problem }) {
  if (!error) return null;
  return (
    <div className="state error" role="alert">
      {error.detail}
      {error.errors?.length ? (
        <ul>
          {error.errors.map((e, i) => (
            <li key={i}>
              <code>{e.path}</code> {e.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function Card({ title, actions, children }: { title?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      {(title || actions) && (
        <header>
          {title && <h2>{title}</h2>}
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

export const Status = ({ value }: { value: string }) => <span className={`badge ${value}`}>{value.replace(/_/g, " ")}</span>;

export function Table<T>({ rows, cols }: { rows: T[]; cols: { label: string; render: (r: T) => ReactNode }[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{cols.map((c) => <th key={c.label}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{cols.map((c) => <td key={c.label}>{c.render(r)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
