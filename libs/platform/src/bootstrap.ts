import { createDb } from "./db.ts";
import { MemoryBus, RabbitBus, type EventBus } from "./events.ts";
import { createTokenVerifier, type TokenVerifier } from "./auth.ts";
import { createLogger, type Logger } from "./logger.ts";
import type { ServiceRuntime } from "./http.ts";
import type { Db } from "./db.ts";

export function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable ${name}`);
}

export function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error(`Environment variable ${name} must be an integer`);
  return n;
}

export interface CommonDeps {
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  logger: Logger;
}

/** Builds infrastructure adapters from environment variables (12-factor). */
export async function commonDepsFromEnv(service: string): Promise<CommonDeps> {
  const logger = createLogger(service);
  const db = createDb(env("DATABASE_URL"), { poolSize: envInt("DATABASE_POOL_SIZE", 10) });
  let bus: EventBus;
  const amqpUrl = process.env.AMQP_URL;
  if (amqpUrl) {
    const rabbit = new RabbitBus(amqpUrl, logger);
    await rabbit.connect();
    bus = rabbit;
  } else {
    if (process.env.NODE_ENV === "production") throw new Error("AMQP_URL is required in production");
    logger.warn("AMQP_URL not set: using in-memory event bus (single-process development only)");
    bus = new MemoryBus();
  }
  const verifier = createTokenVerifier({
    issuer: env("JWT_ISSUER", "http://identity-access:3001"),
    jwksUrl: env("JWKS_URL", "http://identity-access:3001/.well-known/jwks.json"),
  });
  return { db, bus, verifier, logger };
}

/** Standard process lifecycle: listen, then drain gracefully on SIGTERM/SIGINT. */
export async function runService(build: (deps: CommonDeps) => Promise<ServiceRuntime>, port: number): Promise<void> {
  const rt = await build(await commonDepsFromEnv(process.env.SERVICE_NAME ?? "service"));
  const shutdown = async (signal: string) => {
    rt.log.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    try {
      await rt.close();
      process.exit(0);
    } catch (err) {
      rt.log.error({ err }, "error during shutdown");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  await rt.listen(port);
}
