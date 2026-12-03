import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { MemoryBus, createDb, createLogger, createTokenVerifier, type ServiceRuntime } from "@insurance/platform";
import { buildIdentityService } from "../../services/identity-access/src/app.ts";
import { hashSecret } from "../../services/identity-access/src/config.ts";
import { seedIdentity } from "../../services/identity-access/src/seed.ts";
import { buildCustomerProductService } from "../../services/customer-product/src/app.ts";
import { seedProducts } from "../../services/customer-product/src/seed.ts";
import { buildQuotePolicyService } from "../../services/quote-policy/src/app.ts";
import { buildClaimsService } from "../../services/claims/src/app.ts";
import { RulesClaimsAI, type ClaimsAI } from "../../services/claims/src/assistant.ts";
import { buildPaymentsService } from "../../services/payments-billing/src/app.ts";
import { MockPaymentProvider } from "../../services/payments-billing/src/provider.ts";
import { buildNotificationService, MockEmailProvider } from "../../services/notification-document/src/app.ts";
import type { DocumentAnalyzer } from "../../services/notification-document/src/document-ai.ts";
import type { DocumentStore } from "../../services/notification-document/src/storage.ts";
import { buildGateway } from "../../gateway/src/app.ts";

export interface SystemOptions {
  /** Directory for persistent embedded databases; in-memory when omitted. */
  dataDir?: string;
  gatewayPort?: number;
  publicUrl?: string;
  seedPassword: string;
  /** Must be stable across restarts when dataDir is persistent (it encrypts the stored signing keys). */
  keyEncryptionKey?: Buffer;
  logLevel?: string;
  /** "rules" forces the offline claims assistant (deterministic tests); default follows CLAIMS_AI_MODE (Claude, Azure OpenAI or rules). */
  claimsAI?: "env" | "rules" | ClaimsAI;
  /** Where document bytes go; defaults to the database. `npm run dev` passes the DOCUMENT_STORE selection. */
  documents?: DocumentStore;
  /** With a blob store: copy documents still in the database into it after start. */
  moveDocumentsToBlob?: boolean;
  /** Reads consented claim evidence (AC-AI-08); without one, uploads are recorded as not analysed. */
  documentAnalyzer?: DocumentAnalyzer;
  /** AC-CLM-05 limit in paise; 0 or unset turns automatic approval off. */
  autoApproveMaxPaise?: number;
}

export interface System {
  gatewayUrl: string;
  services: ServiceRuntime[];
  bus: MemoryBus;
  email: MockEmailProvider;
  payments: MockPaymentProvider;
  /** Publishes all outboxes and waits until every consumer is idle (deterministic tests). */
  settle(): Promise<void>;
  close(): Promise<void>;
}

const ISSUER = "http://identity-access.local";
const listen = async (app: FastifyInstance, port = 0) => {
  await app.listen({ port, host: "127.0.0.1" });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
};

/**
 * The whole platform in one process: six services (each with its own embedded Postgres) sharing one in-memory
 * event bus, plus the gateway — all on real HTTP ports. Used by e2e tests and `npm run dev`.
 */
export async function startSystem(opts: SystemOptions): Promise<System> {
  const logger = createLogger("system", opts.logLevel ?? "silent");
  const bus = new MemoryBus({ baseDelayMs: 50 });
  const db = (name: string) => createDb(opts.dataDir ? `pglite://${opts.dataDir}/${name}` : "pglite://memory");
  const clientSecret = randomBytes(24).toString("base64url");
  const publicUrl = opts.publicUrl ?? `http://localhost:${opts.gatewayPort ?? 8080}`;

  const identity = await buildIdentityService({
    db: db("identity"),
    bus,
    logger,
    cookieSecure: false,
    config: {
      issuer: ISSUER,
      accessTokenTtlSec: 600,
      refreshTokenTtlSec: 8 * 3600,
      authCodeTtlSec: 60,
      maxFailedLogins: 5,
      lockoutMinutes: 15,
      keyEncryptionKey: opts.keyEncryptionKey ?? randomBytes(32),
      clients: [{ clientId: "gateway-bff", secretHash: hashSecret(clientSecret), redirectUris: [`${publicUrl}/auth/callback`] }],
      scryptN: 4096,
      formSecret: randomBytes(32),
    },
  });
  await identity.ready();
  const identityUrl = await listen(identity.app);
  const verifier = createTokenVerifier({ issuer: ISSUER, jwksUrl: `${identityUrl}/.well-known/jwks.json` });

  const common = { bus, verifier, logger };
  const email = new MockEmailProvider();
  const payments = new MockPaymentProvider();
  const others = [
    await buildCustomerProductService({ ...common, db: db("customer") }),
    await buildQuotePolicyService({ ...common, db: db("policy") }),
    await buildClaimsService({
      ...common,
      db: db("claims"),
      autoApproveMaxPaise: opts.autoApproveMaxPaise ?? 0,
      ...(opts.claimsAI === "rules" ? { ai: new RulesClaimsAI() } : typeof opts.claimsAI === "object" ? { ai: opts.claimsAI } : {}),
    }),
    await buildPaymentsService({ ...common, db: db("payments"), provider: payments }),
    await buildNotificationService({
      ...common,
      db: db("notification"),
      email,
      ...(opts.documents ? { documents: opts.documents, moveExistingToBlob: opts.moveDocumentsToBlob ?? false } : {}),
      ...(opts.documentAnalyzer ? { analyzer: opts.documentAnalyzer } : {}),
    }),
  ];
  const urls: string[] = [];
  for (const s of others) {
    await s.ready();
    urls.push(await listen(s.app));
  }
  const services = [identity, ...others];

  await seedIdentity(identity.db, opts.seedPassword, 4096);
  await seedProducts(others[0]!.db);

  const gateway = await buildGateway(
    {
      upstreams: { identity: identityUrl, customers: urls[0]!, policies: urls[1]!, claims: urls[2]!, payments: urls[3]!, notifications: urls[4]! },
      publicUrl,
      clientId: "gateway-bff",
      clientSecret,
      sessionKey: randomBytes(32),
      cookieSecure: false,
      corsOrigins: [],
      rateLimitPerMinute: 10_000,
    },
    { verifier, logger },
  );
  const gatewayUrl = await listen(gateway, opts.gatewayPort ?? 0);

  async function settle() {
    for (let i = 0; i < 20; i++) {
      let sent = 0;
      // Background jobs (document analysis, automatic claim triage) run as part of settling, like the outbox.
      for (const s of services) sent += (await s.runWorkers()) + (await s.relay.flush());
      await bus.drain();
      if (sent === 0) return;
    }
  }
  await settle();
  for (const s of services) {
    s.relay.start();
    s.startWorkers();
  }

  return {
    gatewayUrl,
    services,
    bus,
    email,
    payments,
    settle,
    async close() {
      await gateway.close();
      for (const s of services) await s.close();
    },
  };
}
