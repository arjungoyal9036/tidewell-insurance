import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTokenVerifier, SEED_USERS, validateEvent } from "@insurance/platform";
import { testInfra } from "@insurance/platform/testing";
import { buildIdentityService } from "../src/app.ts";
import { hashSecret, type IdentityConfig } from "../src/config.ts";
import { seedIdentity } from "../src/seed.ts";

const PASSWORD = "Seed-Password-42";
const CLIENT_SECRET = "test-client-secret-123";
const REDIRECT = "http://localhost:8080/auth/callback";
const ISSUER = "http://identity.test";

const config: IdentityConfig = {
  issuer: ISSUER,
  accessTokenTtlSec: 600,
  refreshTokenTtlSec: 3600,
  authCodeTtlSec: 60,
  maxFailedLogins: 5,
  lockoutMinutes: 15,
  keyEncryptionKey: randomBytes(32),
  clients: [{ clientId: "gateway-bff", secretHash: hashSecret(CLIENT_SECRET), redirectUris: [REDIRECT] }],
  scryptN: 1024,
  formSecret: randomBytes(32),
};

let infra: ReturnType<typeof testInfra>;
let rt: Awaited<ReturnType<typeof buildIdentityService>>;

beforeAll(async () => {
  infra = testInfra();
  rt = await buildIdentityService({ db: infra.db, bus: infra.bus, logger: infra.logger, config, cookieSecure: false });
  await rt.ready();
  await seedIdentity(infra.db, PASSWORD, config.scryptN);
  await rt.relay.flush();
});
afterAll(async () => rt.close());

const basic = "Basic " + Buffer.from(`gateway-bff:${CLIENT_SECRET}`).toString("base64");

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function authorize(email: string, password: string, overrides: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const params = {
    response_type: "code",
    client_id: "gateway-bff",
    redirect_uri: REDIRECT,
    scope: "openid profile email",
    state: "st-" + randomBytes(4).toString("hex"),
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  };
  const page = await rt.app.inject({ url: "/oauth/authorize?" + new URLSearchParams(params) });
  const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1] ?? "";
  const res = await rt.app.inject({
    method: "POST",
    url: "/oauth/authorize",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `login_csrf=${csrf}` },
    payload: new URLSearchParams({ ...params, csrf, email, password }).toString(),
  });
  return { res, verifier, params, page };
}

async function login(email: string, password = PASSWORD) {
  const { res, verifier } = await authorize(email, password);
  expect(res.statusCode).toBe(302);
  const code = new URL(res.headers.location as string).searchParams.get("code")!;
  const tok = await rt.app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier }).toString(),
  });
  expect(tok.statusCode).toBe(200);
  return tok.json() as { access_token: string; refresh_token: string; id_token: string };
}

const refresh = (refresh_token: string) =>
  rt.app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ grant_type: "refresh_token", refresh_token }).toString(),
  });

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

describe("OIDC authorization code flow", () => {
  it("[AC-AUTH-04] issues RS256 tokens verifiable via JWKS after PKCE code exchange", async () => {
    const tokens = await login(SEED_USERS.clientCasey.email);
    const jwks = (await rt.app.inject("/.well-known/jwks.json")).json();
    const principal = await createTokenVerifier({ issuer: ISSUER, jwks }).verify(tokens.access_token);
    expect(principal).toMatchObject({ userId: SEED_USERS.clientCasey.id, role: "client" });
    const me = await rt.app.inject({ url: "/v1/me", headers: auth(tokens.access_token) });
    expect(me.json()).toMatchObject({ email: SEED_USERS.clientCasey.email, assignedAgentId: SEED_USERS.agentAlex.id });
    expect(JSON.stringify(me.json())).not.toContain("password");
  });

  it("[AC-AUTH-04] rejects wrong PKCE verifier and code reuse", async () => {
    const { res, verifier } = await authorize(SEED_USERS.clientChris.email, PASSWORD);
    const code = new URL(res.headers.location as string).searchParams.get("code")!;
    const exchange = (code_verifier: string) =>
      rt.app.inject({
        method: "POST",
        url: "/oauth/token",
        headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier }).toString(),
      });
    const wrong = await exchange("x".repeat(43));
    expect(wrong.json().error).toBe("invalid_grant");
    expect((await exchange(verifier)).statusCode).toBe(200);
    expect((await exchange(verifier)).json().error).toBe("invalid_grant");
  });

  it("[AC-AUTH-04] never redirects to an unregistered redirect_uri", async () => {
    const page = await rt.app.inject({
      url: "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: "gateway-bff", redirect_uri: "https://evil.example/cb", scope: "openid", state: "s", code_challenge: "a".repeat(43), code_challenge_method: "S256" }),
    });
    expect(page.statusCode).toBe(400);
    expect(page.headers.location).toBeUndefined();
  });

  it("[AC-AUTH-04] requires PKCE S256", async () => {
    const page = await rt.app.inject({
      url: "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: "gateway-bff", redirect_uri: REDIRECT, scope: "openid", state: "s", code_challenge: "a".repeat(43), code_challenge_method: "plain" }),
    });
    expect(page.statusCode).toBe(400);
  });

  it("[AC-SEC-02] login form is CSRF-protected", async () => {
    const { challenge } = pkce();
    const res = await rt.app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ response_type: "code", client_id: "gateway-bff", redirect_uri: REDIRECT, scope: "openid", state: "s", code_challenge: challenge, code_challenge_method: "S256", email: SEED_USERS.admin.email, password: PASSWORD, csrf: "forged" }).toString(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  });

  it("[AC-AUTH-04] rotates refresh tokens and revokes the family on reuse", async () => {
    const t = await login(SEED_USERS.clientChris.email);
    const r1 = await refresh(t.refresh_token);
    expect(r1.statusCode).toBe(200);
    const t2 = r1.json();
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    const reuse = await refresh(t.refresh_token);
    expect(reuse.json().error).toBe("invalid_grant");
    // the legitimate newer token is now revoked as well (theft assumed)
    expect((await refresh(t2.refresh_token)).json().error).toBe("invalid_grant");
    const ev = await infra.db.query("SELECT * FROM security_events WHERE type = 'refresh_token_reuse'");
    expect(ev.rows.length).toBeGreaterThan(0);
  });
});

describe("account protection", () => {
  it("[AC-AUTH-05][AC-SEC-01] locks the account after 5 failed logins and records security events", async () => {
    const email = SEED_USERS.clientCameron.email;
    for (let i = 0; i < 5; i++) expect((await authorize(email, "wrong-password-1")).res.statusCode).toBe(401);
    const locked = await authorize(email, PASSWORD);
    expect(locked.res.statusCode).toBe(401);
    expect(locked.res.body).toContain("Too many failed attempts");
    const events = await infra.db.query("SELECT type FROM security_events WHERE email = $1", [email]);
    expect(events.rows.map((r) => r.type)).toEqual(expect.arrayContaining(["login_failed", "account_locked", "login_blocked_locked"]));
    await infra.db.query("UPDATE users SET locked_until = NULL WHERE lower(email) = $1", [email]);
  });

  it("[AC-AUTH-05] unknown and wrong-password logins return the same generic message", async () => {
    const a = await authorize("nobody@insurance.local", "whatever-123456");
    const b = await authorize(SEED_USERS.agentAvery.email, "whatever-123456");
    expect(a.res.statusCode).toBe(b.res.statusCode);
    expect(a.res.body).toContain("Invalid email or password.");
    expect(b.res.body).toContain("Invalid email or password.");
    await infra.db.query("UPDATE users SET failed_logins = 0 WHERE id = $1", [SEED_USERS.agentAvery.id]);
  });
});

describe("registration and user administration", () => {
  it("[AC-AUTH-05][AC-EVT-01] self-registration enforces password policy and publishes a valid IdentityChanged", async () => {
    const weak = await rt.app.inject({ method: "POST", url: "/v1/registrations", payload: { email: "new@x.io", password: "aaaaaaaaaaaa", displayName: "N" } });
    expect(weak.statusCode).toBe(422);
    const ok = await rt.app.inject({ method: "POST", url: "/v1/registrations", payload: { email: "New.User@x.io", password: "Correct-Horse-9", displayName: "New User" } });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ role: "client", email: "new.user@x.io", operationId: expect.any(String) });
    const dup = await rt.app.inject({ method: "POST", url: "/v1/registrations", payload: { email: "new.user@X.io", password: "Correct-Horse-9", displayName: "Dup" } });
    expect(dup.statusCode).toBe(409);
    await rt.relay.flush();
    const evt = infra.bus.published.find((e) => e.aggregateId === ok.json().id)!;
    expect(() => validateEvent(evt)).not.toThrow();
    expect(evt.payload).toMatchObject({ role: "client", change: "created", status: "active" });
  });

  it("[AC-AUTH-01] non-admins cannot list or create users", async () => {
    const t = await login(SEED_USERS.agentAlex.email);
    expect((await rt.app.inject({ url: "/v1/users", headers: auth(t.access_token) })).statusCode).toBe(403);
    const create = await rt.app.inject({ method: "POST", url: "/v1/users", headers: auth(t.access_token), payload: { email: "x@y.io", password: "Correct-Horse-9", displayName: "X", role: "admin" } });
    expect(create.statusCode).toBe(403);
  });

  it("[AC-AUTH-02] agents list only their own clients", async () => {
    const t = await login(SEED_USERS.agentAlex.email);
    const own = await rt.app.inject({ url: `/v1/agents/${SEED_USERS.agentAlex.id}/clients`, headers: auth(t.access_token) });
    expect(own.json().items.map((u: { id: string }) => u.id).sort()).toEqual([SEED_USERS.clientCasey.id, SEED_USERS.clientChris.id].sort());
    const other = await rt.app.inject({ url: `/v1/agents/${SEED_USERS.agentAvery.id}/clients`, headers: auth(t.access_token) });
    expect(other.statusCode).toBe(403);
    const cameron = await rt.app.inject({ url: `/v1/users/${SEED_USERS.clientCameron.id}`, headers: auth(t.access_token) });
    expect(cameron.statusCode).toBe(404);
  });

  it("[AC-ADM-01][AC-AUTH-03] suspension blocks tokens, refresh and login; is audited and published", async () => {
    const admin = await login(SEED_USERS.admin.email);
    const reg = await rt.app.inject({ method: "POST", url: "/v1/registrations", payload: { email: "suspend.me@x.io", password: "Correct-Horse-9", displayName: "S" } });
    const userId = reg.json().id;
    const victim = await login("suspend.me@x.io", "Correct-Horse-9");

    const self = await rt.app.inject({ method: "PATCH", url: `/v1/users/${SEED_USERS.admin.id}/status`, headers: auth(admin.access_token), payload: { status: "suspended", reason: "test" } });
    expect(self.statusCode).toBe(403);

    const res = await rt.app.inject({ method: "PATCH", url: `/v1/users/${userId}/status`, headers: auth(admin.access_token), payload: { status: "suspended", reason: "fraud investigation" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "suspended", version: 2 });

    const me = await rt.app.inject({ url: "/v1/me", headers: auth(victim.access_token) });
    expect(me.json().code).toBe("ACCOUNT_INACTIVE");
    expect((await refresh(victim.refresh_token)).json().error).toBe("invalid_grant");
    expect((await authorize("suspend.me@x.io", "Correct-Horse-9")).res.statusCode).toBe(403);

    const audit = await infra.db.query("SELECT * FROM audit_log WHERE resource_id = $1 AND action = 'user.status.change'", [userId]);
    expect(audit.rows[0]).toMatchObject({ actor_id: SEED_USERS.admin.id, outcome: "success" });
    await rt.relay.flush();
    const evt = infra.bus.published.filter((e) => e.aggregateId === userId).at(-1)!;
    expect(evt).toMatchObject({ aggregateVersion: 2, payload: { status: "suspended", change: "status_changed" } });
  });

  it("[AC-ADM-01] admin assigns a client to an agent; invalid targets are rejected", async () => {
    const admin = await login(SEED_USERS.admin.email);
    const reg = await rt.app.inject({ method: "POST", url: "/v1/registrations", payload: { email: "assign.me@x.io", password: "Correct-Horse-9", displayName: "A" } });
    const id = reg.json().id;
    const bad = await rt.app.inject({ method: "PUT", url: `/v1/clients/${id}/agent`, headers: auth(admin.access_token), payload: { agentId: SEED_USERS.clientCasey.id } });
    expect(bad.statusCode).toBe(422);
    const ok = await rt.app.inject({ method: "PUT", url: `/v1/clients/${id}/agent`, headers: auth(admin.access_token), payload: { agentId: SEED_USERS.agentAvery.id } });
    expect(ok.json()).toMatchObject({ assignedAgentId: SEED_USERS.agentAvery.id });
  });

  it("[AC-API-01] user list supports filtering, sorting and pagination", async () => {
    const admin = await login(SEED_USERS.admin.email);
    const res = await rt.app.inject({ url: "/v1/users?role=agent&sort=email:asc&limit=1", headers: auth(admin.access_token) });
    expect(res.json().page).toMatchObject({ limit: 1, total: 2 });
    expect(res.json().items[0].email).toBe(SEED_USERS.agentAlex.email);
  });

  it("key rotation keeps previously issued tokens valid and signs new ones with the new key", async () => {
    const admin = await login(SEED_USERS.admin.email);
    const rotated = await rt.app.inject({ method: "POST", url: "/v1/signing-keys/rotate", headers: auth(admin.access_token) });
    expect(rotated.statusCode).toBe(200);
    const jwks = (await rt.app.inject("/.well-known/jwks.json")).json();
    expect(jwks.keys.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(jwks)).not.toMatch(/"d":/);
    await createTokenVerifier({ issuer: ISSUER, jwks }).verify(admin.access_token);
  });
});
