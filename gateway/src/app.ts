import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import cors from "@fastify/cors";
import { createLogger, type Logger, type TokenVerifier } from "@insurance/platform";

export const SERVICES = {
  identity: "identity-access",
  customers: "customer-product",
  policies: "quote-policy",
  claims: "claims",
  payments: "payments-billing",
  notifications: "notification-document",
} as const;
type Prefix = keyof typeof SERVICES;

export interface GatewayConfig {
  /** Internal base URL per service, e.g. { identity: "http://identity-access:3001", ... } */
  upstreams: Record<Prefix, string>;
  /** Public base URL of the app as the browser sees it, e.g. http://localhost:8080 */
  publicUrl: string;
  clientId: string;
  clientSecret: string;
  /** 32-byte key for session cookie encryption. */
  sessionKey: Buffer;
  cookieSecure: boolean;
  corsOrigins: string[];
  rateLimitPerMinute: number;
}

interface Session {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  csrf: string;
  user: { id: string; role: string; email: string; name: string };
}

const SESSION_COOKIE = "sid";
const TX_COOKIE = "auth_tx";
const UUIDISH = /^[A-Za-z0-9-]{8,128}$/;
const PASS_REQ_HEADERS = ["content-type", "accept", "idempotency-key"];
const PASS_RES_HEADERS = ["content-type", "content-disposition", "idempotent-replayed", "location", "set-cookie", "cache-control", "content-security-policy"];

// ----------------------------------------------------------------------------- cookie crypto (AES-256-GCM)
function seal(key: Buffer, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
function unseal<T>(key: Buffer, token: string | undefined): T | null {
  if (!token) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}
function cookies(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function buildGateway(cfg: GatewayConfig, deps: { verifier: TokenVerifier; logger?: Logger }): Promise<FastifyInstance> {
  const log = deps.logger ?? createLogger("gateway");
  const app = Fastify({
    loggerInstance: log,
    genReqId: (req) => {
      const h = req.headers["x-correlation-id"];
      return typeof h === "string" && UUIDISH.test(h) ? h : randomUUID();
    },
    trustProxy: true,
    bodyLimit: 6 * 1024 * 1024,
  }) as unknown as FastifyInstance;

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    hsts: { maxAge: 31_536_000, includeSubDomains: true },
  });
  await app.register(cors, { origin: cfg.corsOrigins.length ? cfg.corsOrigins : false, credentials: true });
  await app.register(rateLimit, {
    max: cfg.rateLimitPerMinute,
    timeWindow: "1 minute",
    errorResponseBuilder: (req) => ({ type: "https://errors.insurance.local/RATE_LIMITED", title: "Too many requests", status: 429, code: "RATE_LIMITED", detail: "Too many requests", correlationId: req.id }),
  });

  // Pass bodies through untouched (JSON, form posts, multipart uploads).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-correlation-id", req.id);
  });

  const cookieAttrs = (maxAge: number) => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cfg.cookieSecure ? "; Secure" : ""}`;
  const setSession = (reply: FastifyReply, s: Session | null) =>
    reply.header("set-cookie", s ? `${SESSION_COOKIE}=${seal(cfg.sessionKey, s)}; ${cookieAttrs(8 * 3600)}` : `${SESSION_COOKIE}=; ${cookieAttrs(0)}`);
  const problem = (reply: FastifyReply, req: FastifyRequest, status: number, code: string, detail: string) =>
    reply.status(status).type("application/problem+json").send({ type: `https://errors.insurance.local/${code}`, title: detail, status, code, detail, correlationId: req.id });

  const basicAuth = "Basic " + Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString("base64");
  const callbackUrl = `${cfg.publicUrl}/auth/callback`;

  async function tokenRequest(params: Record<string, string>) {
    const res = await fetch(`${cfg.upstreams.identity}/oauth/token`, {
      method: "POST",
      headers: { authorization: basicAuth, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
    return { ok: res.ok, body: (await res.json()) as Record<string, string | number> };
  }

  async function sessionFromTokens(body: Record<string, string | number>, csrf?: string): Promise<Session> {
    const accessToken = String(body.access_token);
    const p = await deps.verifier.verify(accessToken);
    const idClaims = JSON.parse(Buffer.from(String(body.id_token).split(".")[1] ?? "", "base64url").toString("utf8"));
    return {
      accessToken,
      refreshToken: String(body.refresh_token),
      expiresAt: Date.now() + Number(body.expires_in) * 1000,
      csrf: csrf ?? randomBytes(24).toString("base64url"),
      user: { id: p.userId, role: p.role, email: p.email ?? "", name: String(idClaims.name ?? p.email ?? "") },
    };
  }

  /** Returns a usable session, refreshing the access token shortly before it expires. */
  async function currentSession(req: FastifyRequest, reply: FastifyReply): Promise<Session | null> {
    const s = unseal<Session>(cfg.sessionKey, cookies(req)[SESSION_COOKIE]);
    if (!s) return null;
    if (s.expiresAt - Date.now() > 60_000) return s;
    const r = await tokenRequest({ grant_type: "refresh_token", refresh_token: s.refreshToken });
    if (!r.ok) {
      setSession(reply, null);
      return null;
    }
    const next = await sessionFromTokens(r.body, s.csrf);
    setSession(reply, next);
    return next;
  }

  // ------------------------------------------------------------------------- auth endpoints
  const authLimit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.get("/auth/login", authLimit, async (req, reply) => {
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    reply.header("set-cookie", `${TX_COOKIE}=${seal(cfg.sessionKey, { verifier, state, at: Date.now() })}; ${cookieAttrs(600)}`);
    const q = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: callbackUrl,
      scope: "openid profile email",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return reply.redirect(`/oidc/oauth/authorize?${q}`, 302);
  });

  app.get("/auth/callback", authLimit, async (req, reply) => {
    const { code, state } = req.query as { code?: string; state?: string };
    const tx = unseal<{ verifier: string; state: string; at: number }>(cfg.sessionKey, cookies(req)[TX_COOKIE]);
    reply.header("set-cookie", `${TX_COOKIE}=; ${cookieAttrs(0)}`);
    if (!tx || !code || !state || !safeEqual(tx.state, state) || Date.now() - tx.at > 600_000) {
      return problem(reply, req, 400, "UNAUTHENTICATED", "Sign-in failed or expired; please try again");
    }
    const r = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: callbackUrl, code_verifier: tx.verifier });
    if (!r.ok) return problem(reply, req, 400, "UNAUTHENTICATED", "Sign-in failed; please try again");
    const s = await sessionFromTokens(r.body);
    reply.header("set-cookie", `${SESSION_COOKIE}=${seal(cfg.sessionKey, s)}; ${cookieAttrs(8 * 3600)}`);
    return reply.redirect("/", 302);
  });

  app.get("/auth/session", async (req, reply) => {
    const s = await currentSession(req, reply);
    reply.header("cache-control", "no-store");
    return s ? { authenticated: true, user: s.user, csrfToken: s.csrf } : { authenticated: false };
  });

  app.post("/auth/logout", async (req, reply) => {
    const s = unseal<Session>(cfg.sessionKey, cookies(req)[SESSION_COOKIE]);
    if (s) {
      if (!safeEqual(String(req.headers["x-csrf-token"] ?? ""), s.csrf)) return problem(reply, req, 403, "FORBIDDEN", "CSRF token missing or invalid");
      await fetch(`${cfg.upstreams.identity}/oauth/revoke`, {
        method: "POST",
        headers: { authorization: basicAuth, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: s.refreshToken }).toString(),
      }).catch(() => undefined);
    }
    setSession(reply, null);
    return { ok: true };
  });

  // ------------------------------------------------------------------------- proxying
  async function forward(req: FastifyRequest, reply: FastifyReply, base: string, path: string, bearer?: string) {
    const headers: Record<string, string> = { "x-correlation-id": req.id, "x-forwarded-for": req.ip };
    for (const h of PASS_REQ_HEADERS) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (path.startsWith("/oauth/authorize") && req.headers.cookie) headers.cookie = req.headers.cookie; // login-form CSRF cookie
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    let res: Response;
    try {
      res = await fetch(base + path + query, {
        method: req.method,
        headers,
        redirect: "manual",
        ...(req.body && req.method !== "GET" && req.method !== "HEAD" ? { body: new Uint8Array(req.body as Buffer) } : {}),
      });
    } catch (err) {
      req.log.error({ err, base }, "upstream unavailable");
      return problem(reply, req, 503, "INTERNAL", "Service temporarily unavailable");
    }
    reply.status(res.status);
    for (const h of PASS_RES_HEADERS) {
      const v = h === "set-cookie" ? res.headers.getSetCookie() : res.headers.get(h);
      if (v && (!Array.isArray(v) || v.length)) reply.header(h, v);
    }
    return reply.send(Buffer.from(await res.arrayBuffer()));
  }

  // Identity provider endpoints (login page, discovery) — public, same origin as the app.
  app.all("/oidc/*", async (req, reply) => {
    const path = "/" + (req.params as { "*": string })["*"];
    if (!/^\/(oauth\/authorize|\.well-known\/(openid-configuration|jwks\.json))$/.test(path)) return problem(reply, req, 404, "NOT_FOUND", "Not found");
    return forward(req, reply, cfg.upstreams.identity, path);
  });

  // Admin-wide audit log: fan out to all six services and merge (AC-ADM-02).
  app.get("/api/admin/audit-logs", async (req, reply) => {
    const s = await currentSession(req, reply);
    if (!s) return problem(reply, req, 401, "UNAUTHENTICATED", "Authentication required");
    if (s.user.role !== "admin") return problem(reply, req, 403, "FORBIDDEN", "Requires role: admin");
    const qs = new URLSearchParams(req.query as Record<string, string>);
    const limit = Math.min(Number(qs.get("limit") ?? 50), 100);
    qs.set("limit", String(limit));
    qs.delete("offset");
    const results = await Promise.all(
      Object.values(cfg.upstreams).map(async (base) => {
        const r = await fetch(`${base}/v1/audit-logs?${qs}`, { headers: { authorization: `Bearer ${s.accessToken}`, "x-correlation-id": req.id } }).catch(() => null);
        return r?.ok ? ((await r.json()) as { items: { occurredAt: string }[]; page: { total: number } }) : { items: [], page: { total: 0 } };
      }),
    );
    const items = results.flatMap((r) => r.items).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, limit);
    return { items, page: { limit, offset: 0, total: results.reduce((n, r) => n + r.page.total, 0) } };
  });

  app.all("/api/:service/*", async (req, reply) => {
    const { service } = req.params as { service: string };
    const rest = "/" + (req.params as { "*": string })["*"];
    if (!(service in SERVICES) || !rest.startsWith("/v1/")) return problem(reply, req, 404, "NOT_FOUND", "Not found");
    const s = await currentSession(req, reply);
    if (s && req.method !== "GET" && req.method !== "HEAD") {
      // Double-submit CSRF protection for cookie-authenticated mutations (AC-SEC-02).
      if (!safeEqual(String(req.headers["x-csrf-token"] ?? ""), s.csrf)) return problem(reply, req, 403, "FORBIDDEN", "CSRF token missing or invalid");
    }
    return forward(req, reply, cfg.upstreams[service as Prefix], rest, s?.accessToken);
  });

  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    const checks = Object.fromEntries(
      await Promise.all(Object.entries(cfg.upstreams).map(async ([k, base]) => [k, (await fetch(`${base}/health/ready`).then((r) => r.ok).catch(() => false)) ? "ok" : "fail"])),
    );
    const ok = Object.values(checks).every((v) => v === "ok");
    reply.status(ok ? 200 : 503);
    return { status: ok ? "ready" : "not_ready", checks };
  });

  return app;
}
