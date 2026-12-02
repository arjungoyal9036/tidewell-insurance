import { fileURLToPath } from "node:url";
import formbody from "@fastify/formbody";
import {
  ServiceRuntime,
  createTokenVerifier,
  loadMigrations,
  type Db,
  type EventBus,
  type Logger,
  type TokenVerifier,
} from "@insurance/platform";
import type { IdentityConfig } from "./config.ts";
import { KeyStore } from "./domain/keys.ts";
import { registerOidcRoutes } from "./routes/oidc.ts";
import { registerUserRoutes } from "./routes/users.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));

export interface IdentityDeps {
  db: Db;
  bus: EventBus;
  logger?: Logger;
  config: IdentityConfig;
  cookieSecure?: boolean;
}

/** Verifies tokens against this service's own key store (no HTTP round-trip to itself). */
function localVerifier(keys: KeyStore, issuer: string): TokenVerifier {
  let cached: { at: number; v: TokenVerifier } | undefined;
  return {
    async verify(token) {
      if (!cached || Date.now() - cached.at > 10_000) {
        cached = { at: Date.now(), v: createTokenVerifier({ issuer, jwks: await keys.jwks() }) };
      }
      return cached.v.verify(token);
    },
  };
}

export async function buildIdentityService(deps: IdentityDeps): Promise<ServiceRuntime & { keys: KeyStore }> {
  const keys = new KeyStore(deps.db, deps.config.keyEncryptionKey);
  const verifier = localVerifier(keys, deps.config.issuer);
  const rt = new ServiceRuntime({
    service: "identity-access",
    description: "OIDC provider, users, roles, account status and agent assignments",
    db: deps.db,
    bus: deps.bus,
    verifier,
    migrations: loadMigrations(MIGRATIONS),
    ...(deps.logger ? { logger: deps.logger } : {}),
    accountStatus: async (userId) => {
      const r = await deps.db.query<{ status: string }>("SELECT status FROM users WHERE id = $1", [userId]);
      return r.rows[0]?.status ?? "deactivated";
    },
  });
  await rt.init();
  await rt.app.register(formbody, { bodyLimit: 16 * 1024 });
  await rt.migrate();
  await keys.ensureKey();
  registerOidcRoutes(rt.app, { db: deps.db, config: deps.config, keys, verifier, cookieSecure: deps.cookieSecure ?? true });
  registerUserRoutes(rt.app, { db: deps.db, config: deps.config, keys });
  return Object.assign(rt, { keys });
}
