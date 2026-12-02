import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type CryptoKey } from "jose";
import { createTokenVerifier, API_AUDIENCE, type TokenVerifier } from "./auth.ts";
import { createEnvelope, type EventEnvelope, MemoryBus } from "./events.ts";
import { createDb, type Db } from "./db.ts";
import { createLogger } from "./logger.ts";
import type { Role } from "./principals.ts";

export const TEST_ISSUER = "http://identity.test";

export interface TestKeys {
  jwks: JSONWebKeySet;
  privateKey: CryptoKey;
  kid: string;
  verifier: TokenVerifier;
  sign(user: { userId: string; role: Role; email?: string }, opts?: { expiresIn?: string; audience?: string }): Promise<string>;
}

export async function createTestKeys(): Promise<TestKeys> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const kid = randomUUID();
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  const jwks = { keys: [jwk] };
  return {
    jwks,
    privateKey,
    kid,
    verifier: createTokenVerifier({ issuer: TEST_ISSUER, jwks }),
    sign: (u, opts = {}) =>
      new SignJWT({ role: u.role, email: u.email ?? `${u.userId}@test.local` })
        .setProtectedHeader({ alg: "RS256", kid })
        .setSubject(u.userId)
        .setIssuer(TEST_ISSUER)
        .setAudience(opts.audience ?? API_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(opts.expiresIn ?? "10m")
        .sign(privateKey),
  };
}

export interface TestUser {
  userId: string;
  role: Role;
  email: string;
  displayName: string;
  status: "active" | "suspended" | "deactivated";
  assignedAgentId: string | null;
}

export function testUser(role: Role, overrides: Partial<TestUser> = {}): TestUser {
  const userId = overrides.userId ?? randomUUID();
  return {
    userId,
    role,
    email: `${role}-${userId.slice(0, 8)}@test.local`,
    displayName: `Test ${role}`,
    status: "active",
    assignedAgentId: null,
    ...overrides,
  };
}

/** An IdentityChanged envelope as identity-access would publish it. */
export function identityChanged(u: TestUser, version = 1, change = "created"): EventEnvelope {
  return createEnvelope("identity-access", {
    eventType: "IdentityChanged",
    aggregateType: "User",
    aggregateId: u.userId,
    aggregateVersion: version,
    actor: { id: "system", role: "system" },
    correlationId: randomUUID(),
    payload: {
      userId: u.userId,
      email: u.email,
      displayName: u.displayName,
      role: u.role,
      status: u.status,
      assignedAgentId: u.assignedAgentId,
      change,
    },
  });
}

export function testInfra(): { db: Db; bus: MemoryBus; logger: ReturnType<typeof createLogger> } {
  return {
    db: createDb("pglite://memory"),
    bus: new MemoryBus({ baseDelayMs: 1 }),
    logger: createLogger("test", process.env.TEST_LOG_LEVEL ?? "silent"),
  };
}
