import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API_AUDIENCE, bearerToken, type Db, type Queryable, type Row, type TokenVerifier } from "@insurance/platform";
import { hashSecret, type IdentityConfig, type OAuthClient } from "../config.ts";
import type { KeyStore } from "../domain/keys.ts";
import { fakeVerify, verifyPassword } from "../domain/passwords.ts";
import { recordSecurityEvent } from "../domain/users.ts";
import { renderLoginPage, renderErrorPage } from "../login-page.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (buf: Buffer) => buf.toString("base64url");
const token = () => b64url(randomBytes(32));

interface AuthorizeParams {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  state: string;
  code_challenge: string;
  code_challenge_method: string;
  nonce?: string;
}

class OAuthError extends Error {
  readonly error: string;
  readonly status: number;
  constructor(error: string, description: string, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function registerOidcRoutes(
  app: FastifyInstance,
  deps: { db: Db; config: IdentityConfig; keys: KeyStore; verifier: TokenVerifier; cookieSecure: boolean },
): void {
  const { db, config, keys } = deps;
  const formActionOrigins = [...new Set(config.clients.flatMap((c) => c.redirectUris.map((u) => new URL(u).origin)))];
  const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formActionOrigins.join(" ")}; frame-ancestors 'none'; base-uri 'none'`;

  const clientById = (id: string | undefined) => config.clients.find((c) => c.clientId === id);

  /** Validates client + redirect URI first: errors before that point must never redirect (open-redirect defense). */
  function validateAuthorize(p: Partial<AuthorizeParams>): { client: OAuthClient; params: AuthorizeParams } {
    const client = clientById(p.client_id);
    if (!client) throw new OAuthError("invalid_client", "Unknown client");
    if (!p.redirect_uri || !client.redirectUris.includes(p.redirect_uri))
      throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    if (p.response_type !== "code") throw new OAuthError("unsupported_response_type", "Only response_type=code is supported");
    if (p.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge ?? ""))
      throw new OAuthError("invalid_request", "PKCE with code_challenge_method=S256 is required");
    if (!(p.scope ?? "").split(" ").includes("openid")) throw new OAuthError("invalid_scope", "scope must include openid");
    if (!p.state || p.state.length > 512) throw new OAuthError("invalid_request", "state is required");
    if (p.nonce && p.nonce.length > 512) throw new OAuthError("invalid_request", "nonce too long");
    return { client, params: p as AuthorizeParams };
  }

  function sendLogin(reply: FastifyReply, params: AuthorizeParams, error?: string, status = 200) {
    const csrf = token();
    reply
      .status(status)
      .header("content-security-policy", csp)
      .header("cache-control", "no-store")
      .header(
        "set-cookie",
        `login_csrf=${csrf}; Path=/; HttpOnly; SameSite=Strict; Max-Age=900${deps.cookieSecure ? "; Secure" : ""}`,
      )
      .type("text/html; charset=utf-8")
      .send(renderLoginPage(params as unknown as Record<string, string>, csrf, error));
  }

  app.get("/.well-known/openid-configuration", async () => ({
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}/oauth/authorize`,
    token_endpoint: `${config.issuer}/oauth/token`,
    revocation_endpoint: `${config.issuer}/oauth/revoke`,
    userinfo_endpoint: `${config.issuer}/oauth/userinfo`,
    jwks_uri: `${config.issuer}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
  }));

  app.get("/.well-known/jwks.json", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return keys.jwks();
  });

  app.get("/oauth/authorize", async (req, reply) => {
    try {
      const { params } = validateAuthorize(req.query as Partial<AuthorizeParams>);
      sendLogin(reply, params);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      reply.status(400).header("content-security-policy", csp).type("text/html; charset=utf-8").send(renderErrorPage(err.message));
    }
  });

  app.post("/oauth/authorize", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<AuthorizeParams> & { email?: string; password?: string; csrf?: string };
    let params: AuthorizeParams;
    try {
      params = validateAuthorize(body).params;
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      return reply.status(400).header("content-security-policy", csp).type("text/html; charset=utf-8").send(renderErrorPage(err.message));
    }
    const cookieCsrf = parseCookies(req.headers.cookie).login_csrf;
    if (!cookieCsrf || !body.csrf || !safeEqual(cookieCsrf, body.csrf)) {
      return sendLogin(reply, params, "Your session expired. Please sign in again.", 403);
    }
    const email = String(body.email ?? "").trim().toLowerCase().slice(0, 254);
    const password = String(body.password ?? "").slice(0, 256);
    const generic = "Invalid email or password.";
    const ip = req.ip;

    const { rows } = await db.query("SELECT * FROM users WHERE lower(email) = $1", [email]);
    const user = rows[0];
    if (!user) {
      await fakeVerify(config.scryptN);
      await recordSecurityEvent(db, { type: "login_failed", email, ip, correlationId: req.id, details: { reason: "unknown_user" } });
      return sendLogin(reply, params, generic, 401);
    }
    if (user.locked_until && Date.parse(user.locked_until) > Date.now()) {
      await recordSecurityEvent(db, { type: "login_blocked_locked", userId: user.id, email, ip, correlationId: req.id });
      return sendLogin(reply, params, "Too many failed attempts. Try again later.", 401);
    }
    if (!(await verifyPassword(password, user.password_hash))) {
      const failed = user.failed_logins + 1;
      const lock = failed >= config.maxFailedLogins;
      await db.query(
        `UPDATE users SET failed_logins = $2, locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4) ELSE locked_until END
         WHERE id = $1`,
        [user.id, lock ? 0 : failed, lock, config.lockoutMinutes],
      );
      await recordSecurityEvent(db, { type: "login_failed", userId: user.id, email, ip, correlationId: req.id, details: { failed } });
      if (lock) await recordSecurityEvent(db, { type: "account_locked", userId: user.id, email, ip, correlationId: req.id });
      return sendLogin(reply, params, lock ? "Too many failed attempts. Try again later." : generic, 401);
    }
    if (user.status !== "active") {
      await recordSecurityEvent(db, { type: "login_inactive_account", userId: user.id, email, ip, correlationId: req.id });
      return sendLogin(reply, params, "This account is not active. Please contact support.", 403);
    }
    const code = token();
    await db.tx(async (q) => {
      await q.query("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1", [user.id]);
      await q.query(
        `INSERT INTO auth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, nonce, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(secs => $8))`,
        [sha256(code), params.client_id, user.id, params.redirect_uri, params.code_challenge, params.scope, params.nonce ?? null, config.authCodeTtlSec],
      );
      await recordSecurityEvent(q, { type: "login_succeeded", userId: user.id, email, ip, correlationId: req.id });
    });
    const target = new URL(params.redirect_uri);
    target.searchParams.set("code", code);
    target.searchParams.set("state", params.state);
    reply.header("set-cookie", `login_csrf=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${deps.cookieSecure ? "; Secure" : ""}`);
    return reply.redirect(target.toString(), 302);
  });

  function authenticateClient(req: FastifyRequest, body: Record<string, string>): OAuthClient {
    let id = body.client_id;
    let secret = body.client_secret;
    const auth = req.headers.authorization;
    if (auth?.startsWith("Basic ")) {
      const [u, p] = Buffer.from(auth.slice(6), "base64").toString("utf8").split(":");
      id = decodeURIComponent(u ?? "");
      secret = decodeURIComponent(p ?? "");
    }
    const client = clientById(id);
    if (!client || !secret || !safeEqual(hashSecret(secret), client.secretHash)) {
      throw new OAuthError("invalid_client", "Client authentication failed", 401);
    }
    return client;
  }

  async function issueTokens(q: Queryable, user: Row, clientId: string, scope: string, familyId: string, nonce?: string | null) {
    const accessToken = await keys.sign(
      { role: user.role, email: user.email, azp: clientId, scope },
      { subject: user.id, audience: API_AUDIENCE, issuer: config.issuer, ttlSec: config.accessTokenTtlSec },
    );
    const idToken = await keys.sign(
      { email: user.email, name: user.display_name, role: user.role, ...(nonce ? { nonce } : {}) },
      { subject: user.id, audience: clientId, issuer: config.issuer, ttlSec: config.accessTokenTtlSec },
    );
    const refreshToken = token();
    await q.query(
      `INSERT INTO refresh_tokens (id, token_hash, family_id, user_id, client_id, scope, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))`,
      [randomUUID(), sha256(refreshToken), familyId, user.id, clientId, scope, config.refreshTokenTtlSec],
    );
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: config.accessTokenTtlSec,
      refresh_token: refreshToken,
      id_token: idToken,
      scope,
    };
  }

  app.post("/oauth/token", async (req, reply) => {
    reply.header("cache-control", "no-store").header("pragma", "no-cache");
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      const client = authenticateClient(req, body);
      if (body.grant_type === "authorization_code") {
        return await db.tx(async (q) => {
          const { rows } = await q.query("SELECT * FROM auth_codes WHERE code_hash = $1 FOR UPDATE", [sha256(body.code ?? "")]);
          const c = rows[0];
          const challenge = b64url(createHash("sha256").update(body.code_verifier ?? "").digest());
          if (
            !c ||
            c.used_at ||
            Date.parse(c.expires_at) < Date.now() ||
            c.client_id !== client.clientId ||
            c.redirect_uri !== body.redirect_uri ||
            !safeEqual(challenge, c.code_challenge)
          ) {
            throw new OAuthError("invalid_grant", "Authorization code is invalid, expired, or already used");
          }
          await q.query("UPDATE auth_codes SET used_at = now() WHERE code_hash = $1", [c.code_hash]);
          const user = (await q.query("SELECT * FROM users WHERE id = $1", [c.user_id])).rows[0]!;
          if (user.status !== "active") throw new OAuthError("invalid_grant", "Account is not active");
          return issueTokens(q, user, client.clientId, c.scope, randomUUID(), c.nonce);
        });
      }
      if (body.grant_type === "refresh_token") {
        const result = await db.tx(async (q) => {
          const { rows } = await q.query("SELECT * FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE", [
            sha256(body.refresh_token ?? ""),
          ]);
          const rt = rows[0];
          if (!rt || rt.client_id !== client.clientId) return { error: "invalid" as const };
          if (rt.revoked_at || rt.rotated_at) {
            // AC-AUTH-04: reuse of a rotated token ⇒ assume theft, revoke the whole family.
            await q.query("UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL", [rt.family_id]);
            await recordSecurityEvent(q, { type: "refresh_token_reuse", userId: rt.user_id, ip: req.ip, correlationId: req.id });
            return { error: "reuse" as const };
          }
          if (Date.parse(rt.expires_at) < Date.now()) return { error: "invalid" as const };
          const user = (await q.query("SELECT * FROM users WHERE id = $1", [rt.user_id])).rows[0]!;
          if (user.status !== "active") {
            await q.query("UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1", [rt.family_id]);
            return { error: "inactive" as const };
          }
          await q.query("UPDATE refresh_tokens SET rotated_at = now() WHERE id = $1", [rt.id]);
          return { tokens: await issueTokens(q, user, client.clientId, rt.scope, rt.family_id) };
        });
        if ("tokens" in result) return result.tokens;
        throw new OAuthError("invalid_grant", "Refresh token is invalid, expired, or revoked");
      }
      throw new OAuthError("unsupported_grant_type", "Supported: authorization_code, refresh_token");
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      return reply.status(err.status).send({ error: err.error, error_description: err.message });
    }
  });

  app.post("/oauth/revoke", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      const client = authenticateClient(req, body);
      await db.query(
        `UPDATE refresh_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND client_id = $2 AND family_id =
           (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
        [sha256(body.token ?? ""), client.clientId],
      );
      return reply.status(200).send({});
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      return reply.status(err.status).send({ error: err.error, error_description: err.message });
    }
  });

  app.get("/oauth/userinfo", async (req, reply) => {
    const t = bearerToken(req.headers.authorization);
    if (!t) return reply.status(401).send({ error: "invalid_token" });
    try {
      const p = await deps.verifier.verify(t);
      const u = (await db.query("SELECT * FROM users WHERE id = $1", [p.userId])).rows[0];
      if (!u || u.status !== "active") return reply.status(401).send({ error: "invalid_token" });
      return { sub: u.id, email: u.email, name: u.display_name, role: u.role };
    } catch {
      return reply.status(401).send({ error: "invalid_token" });
    }
  });
}
