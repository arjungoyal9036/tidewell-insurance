/** Thin client for the gateway. The browser holds no tokens: the session is an HttpOnly cookie + CSRF header. */

export type Role = "client" | "agent" | "admin";
export interface User {
  id: string;
  role: Role;
  email: string;
  name: string;
}
export interface Page<T> {
  items: T[];
  page: { limit: number; offset: number; total: number };
}
export interface Problem {
  status: number;
  code: string;
  detail: string;
  correlationId?: string;
  errors?: { path: string; message: string }[];
}

export class ApiError extends Error {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem.detail);
    this.problem = problem;
  }
}

let csrfToken = "";

export async function loadSession(): Promise<User | null> {
  const res = await fetch("/auth/session", { credentials: "include" });
  const body = await res.json();
  csrfToken = body.csrfToken ?? "";
  return body.authenticated ? body.user : null;
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.method && init.method !== "GET") headers["x-csrf-token"] = csrfToken;
  if (init.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;
  const res = await fetch(`/api${path}`, {
    method: init.method ?? "GET",
    credentials: "include",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    throw new ApiError({
      status: res.status,
      code: data?.code ?? "INTERNAL",
      detail: data?.detail ?? res.statusText,
      correlationId: data?.correlationId ?? res.headers.get("x-correlation-id") ?? undefined,
      errors: data?.errors,
    });
  }
  return data as T;
}

export async function logout() {
  await fetch("/auth/logout", { method: "POST", credentials: "include", headers: { "x-csrf-token": csrfToken } });
  window.location.assign("/");
}

const inrWhole = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const inrExact = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** All amounts are Indian Rupees in paise; shown with Indian digit grouping (₹1,25,000). */
export const money = (paise: number, _currency?: string) => (paise % 100 === 0 ? inrWhole : inrExact).format(paise / 100);
const dayFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });
const dayTimeFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
/** Dates as people in India write them: 25 Nov 2026. A bare YYYY-MM-DD is a calendar day, not a UTC instant. */
export const date = (iso?: string | null) => (iso ? dayFmt.format(new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00` : iso)) : "—");
/** Date and time: 3 Dec 2026, 12:03 pm. */
export const dateTime = (iso?: string | null) => (iso ? dayTimeFmt.format(new Date(iso)) : "—");
/** "under_review" → "Under review", "damage" → "Damage". */
export const label = (v?: string | null) => (v ? (v.charAt(0).toUpperCase() + v.slice(1)).replaceAll("_", " ") : "—");

/** Multipart upload (claim evidence). */
export async function upload<T = unknown>(path: string, form: FormData): Promise<T> {
  const res = await fetch(`/api${path}`, { method: "POST", credentials: "include", headers: { "x-csrf-token": csrfToken }, body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError({ status: res.status, code: data.code ?? "INTERNAL", detail: data.detail ?? res.statusText, correlationId: data.correlationId });
  return data as T;
}
