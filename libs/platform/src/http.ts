import { randomUUID } from "node:crypto";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from "fastify";
import helmet from "@fastify/helmet";
import swagger from "@fastify/swagger";
import { Registry, Histogram, Gauge, Counter, collectDefaultMetrics } from "prom-client";
import type { Logger } from "pino";
import { AppError, badRequest, forbidden, accountInactive, unauthenticated, toProblem } from "./errors.ts";
import { bearerToken, type TokenVerifier } from "./auth.ts";
import { migrate, type Db, type Migration, type Queryable } from "./db.ts";
import { platformMigrations } from "./platform-migration.ts";
import type { Actor, EventBus, EventEnvelope, ServiceName } from "./events.ts";
import { OutboxRelay, idempotentHandler } from "./outbox.ts";
import { writeAudit, registerAuditRoutes } from "./audit.ts";
import type { Principal, Role } from "./principals.ts";
import { createLogger } from "./logger.ts";
import { PollingWorker } from "./worker.ts";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    operationId: string;
  }
  interface FastifyContextConfig {
    /** Route does not require a bearer token. */
    public?: boolean;
  }
}

const UUIDISH = /^[A-Za-z0-9-]{8,128}$/;

export function requirePrincipal(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthenticated();
  return req.principal;
}

/** Role check (AC-AUTH-01). Denials are audited centrally by the error handler. */
export function requireRole(req: FastifyRequest, ...roles: Role[]): Principal {
  const p = requirePrincipal(req);
  if (!roles.includes(p.role)) throw forbidden(`Requires role: ${roles.join(" or ")}`);
  return p;
}

export interface RequestContext {
  principal: Principal;
  actor: Actor;
  correlationId: string;
  operationId: string;
}

export function ctx(req: FastifyRequest): RequestContext {
  const principal = requirePrincipal(req);
  return {
    principal,
    actor: { id: principal.userId, role: principal.role },
    correlationId: req.id,
    operationId: req.operationId,
  };
}

export interface RuntimeOptions {
  service: ServiceName;
  version?: string;
  description?: string;
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  migrations: Migration[];
  logger?: Logger;
  outboxIntervalMs?: number;
  /** Returns the account status for a user, or null if unknown. Default: local `principals` projection. */
  accountStatus?: (userId: string) => Promise<string | null>;
  bodyLimit?: number;
  /** Overrides the default API Content-Security-Policy directives (e.g. for server-rendered pages). */
  cspDirectives?: Record<string, string[]>;
}

type ConsumerFn = (e: EventEnvelope, q: Queryable) => Promise<void>;

/**
 * One service process: Fastify app with security headers, correlation IDs, problem+json errors, JWT auth,
 * health/readiness, Prometheus metrics and OpenAPI; plus migrations, the outbox relay and event consumers.
 */
export class ServiceRuntime {
  readonly app: FastifyInstance;
  readonly db: Db;
  readonly bus: EventBus;
  readonly relay: OutboxRelay;
  readonly log: Logger;
  readonly metrics: Registry;
  readonly service: ServiceName;
  private readonly opts: RuntimeOptions;
  private readonly handlers = new Map<string, ConsumerFn>();
  /** Background jobs (see PollingWorker); started with the relay, stopped on close. */
  readonly workers: PollingWorker[] = [];
  private readonly eventsConsumed: Counter;

  constructor(opts: RuntimeOptions) {
    this.opts = opts;
    this.service = opts.service;
    this.db = opts.db;
    this.bus = opts.bus;
    this.log = opts.logger ?? createLogger(opts.service);
    this.relay = new OutboxRelay(opts.db, opts.bus, this.log, opts.outboxIntervalMs);
    this.metrics = new Registry();
    this.metrics.setDefaultLabels({ service: opts.service });
    this.eventsConsumed = new Counter({
      name: "events_consumed_total",
      help: "Domain events handled by this service",
      labelNames: ["event_type", "outcome"],
      registers: [this.metrics],
    });
    this.app = Fastify({
      loggerInstance: this.log,
      logController: new LogController({
        requestIdLogLabel: "correlationId",
        disableRequestLogging: (req) => req.url.startsWith("/health") || req.url === "/metrics",
      }),
      genReqId: (req) => {
        const h = req.headers["x-correlation-id"];
        return typeof h === "string" && UUIDISH.test(h) ? h : randomUUID();
      },
      bodyLimit: opts.bodyLimit ?? 1024 * 1024,
      trustProxy: true,
      ajv: { customOptions: { removeAdditional: false, useDefaults: true, coerceTypes: "array", allErrors: false } },
    }) as unknown as FastifyInstance;
  }

  /** Registers plugins and cross-cutting hooks. Call before adding routes. */
  async init(): Promise<void> {
    const { app, opts } = this;
    await app.register(helmet, {
      contentSecurityPolicy: {
        directives: opts.cspDirectives ?? { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      },
      hsts: { maxAge: 31_536_000, includeSubDomains: true },
    });
    await app.register(swagger, {
      openapi: {
        openapi: "3.1.0",
        info: { title: opts.service, version: opts.version ?? "1.0.0", description: opts.description ?? "" },
        components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
        security: [{ bearer: [] }],
      },
    });

    app.decorateRequest("principal", null);
    app.decorateRequest("operationId", "");
    const duration = new Histogram({
      name: "http_request_duration_seconds",
      help: "HTTP request latency",
      labelNames: ["method", "route", "status_code"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.metrics],
    });
    collectDefaultMetrics({ register: this.metrics });
    new Gauge({
      name: "outbox_pending_events",
      help: "Events written but not yet published",
      registers: [this.metrics],
      collect: async function (this: Gauge) {
        // Bound below; `this` is the gauge.
        this.set(await relayRef.pendingCount().catch(() => -1));
      },
    });
    const relayRef = this.relay;

    const statusOf =
      opts.accountStatus ??
      (async (userId: string) => {
        const r = await this.db.query<{ status: string }>("SELECT status FROM principals WHERE user_id = $1", [userId]);
        return r.rows[0]?.status ?? null;
      });

    app.addHook("onRequest", async (req, reply) => {
      reply.header("x-correlation-id", req.id);
      req.operationId = randomUUID();
      if (!req.url.startsWith("/v1/") || req.routeOptions.config?.public) return;
      const token = bearerToken(req.headers.authorization);
      if (!token) throw unauthenticated();
      const principal = await opts.verifier.verify(token);
      const status = await statusOf(principal.userId);
      if (status && status !== "active") throw accountInactive();
      req.principal = principal;
    });

    app.addHook("onResponse", async (req, reply) => {
      duration
        .labels(req.method, req.routeOptions.url ?? "unmatched", String(reply.statusCode))
        .observe(reply.elapsedTime / 1000);
    });

    app.setNotFoundHandler((req, reply) => {
      reply
        .status(404)
        .type("application/problem+json")
        .send(toProblem(new AppError(404, "NOT_FOUND", `Route ${req.method} ${req.url.split("?")[0]} not found`), req.id));
    });

    app.setErrorHandler(async (err: Error & Record<string, unknown>, req, reply) => {
      let e: AppError;
      if (err instanceof AppError) e = err;
      else if (Array.isArray(err.validation)) {
        const errors = (err.validation as { instancePath?: string; message?: string; params?: Record<string, unknown> }[]).map(
          (v) => ({
            path: v.instancePath || (v.params?.missingProperty ? `/${v.params.missingProperty}` : "/"),
            message: v.message ?? "invalid",
          }),
        );
        e = badRequest(`Request ${String(err.validationContext ?? "input")} is invalid`, errors);
      } else if (err.statusCode === 413) e = new AppError(413, "PAYLOAD_TOO_LARGE", "Payload too large");
      else if (err.statusCode === 415) e = new AppError(415, "UNSUPPORTED_MEDIA_TYPE", String(err.message));
      else if (err.statusCode === 429) e = new AppError(429, "RATE_LIMITED", "Too many requests");
      else if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500)
        e = badRequest(String(err.message));
      else {
        req.log.error({ err }, "unhandled error");
        e = new AppError(500, "INTERNAL", "An unexpected error occurred");
      }
      const denied = e.code === "FORBIDDEN" || (e as AppError & { auditDenied?: boolean }).auditDenied;
      if (denied && req.principal) {
        await writeAudit(this.db, {
          actorId: req.principal.userId,
          actorRole: req.principal.role,
          action: `${req.method} ${req.routeOptions.url ?? req.url}`,
          resourceType: "http",
          resourceId: (req.params as Record<string, string> | undefined)?.id ?? null,
          outcome: "denied",
          correlationId: req.id,
          details: { code: e.code },
        }).catch((auditErr) => req.log.error({ err: auditErr }, "failed to write denial audit"));
      }
      reply.status(e.status).type("application/problem+json").send(toProblem(e, req.id));
    });

    app.get("/health/live", { config: { public: true }, schema: { hide: true } }, async () => ({ status: "ok" }));
    app.get("/health/ready", { config: { public: true }, schema: { hide: true } }, async (_req, reply) => {
      const checks: Record<string, string> = {};
      try {
        await this.db.ping();
        checks.database = "ok";
      } catch {
        checks.database = "fail";
      }
      checks.eventBus = this.bus.isHealthy() ? "ok" : "fail";
      const ok = Object.values(checks).every((v) => v === "ok");
      reply.status(ok ? 200 : 503);
      return { status: ok ? "ready" : "not_ready", checks };
    });
    app.get("/metrics", { config: { public: true }, schema: { hide: true } }, async (_req, reply) => {
      reply.type(this.metrics.contentType);
      return this.metrics.metrics();
    });
    app.get("/openapi.json", { config: { public: true }, schema: { hide: true } }, async () => app.swagger());

    registerAuditRoutes(app, this.db, this.service);
  }

  /** Runs platform + service migrations. */
  async migrate(): Promise<string[]> {
    return migrate(this.db, [...platformMigrations, ...this.opts.migrations]);
  }

  /** Registers an idempotent handler for an event type (consumed via the service's own queue). */
  on(eventType: string, handler: ConsumerFn): void {
    this.handlers.set(eventType, handler);
  }

  /** Registers a background job. It starts with the relay (listen / ready({ relay: true }) / startWorkers). */
  addWorker(name: string, run: () => Promise<number>, intervalMs?: number): PollingWorker {
    const w = new PollingWorker(name, run, this.log, intervalMs);
    this.workers.push(w);
    return w;
  }

  /** Runs every worker once (tests and the in-process system); returns the number of items handled. */
  async runWorkers(): Promise<number> {
    let n = 0;
    for (const w of this.workers) n += await w.runOnce();
    return n;
  }

  startWorkers(): void {
    for (const w of this.workers) w.start();
  }

  consumedEventTypes(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async startConsumers(): Promise<void> {
    if (this.handlers.size === 0) return;
    const dispatch = idempotentHandler(this.db, this.service, async (e, q) => {
      const h = this.handlers.get(e.eventType);
      if (h) await h(e, q);
    });
    await this.bus.subscribe(this.service, this.consumedEventTypes(), async (e) => {
      try {
        await dispatch(e);
        this.eventsConsumed.labels(e.eventType, "ok").inc();
      } catch (err) {
        this.eventsConsumed.labels(e.eventType, "error").inc();
        this.log.warn({ err, eventType: e.eventType, eventId: e.eventId, correlationId: e.correlationId }, "handler failed");
        throw err;
      }
    });
  }

  /** For in-process harness/tests: wire everything without listening on a port. */
  async ready(opts: { relay?: boolean } = {}): Promise<void> {
    await this.migrate();
    await this.startConsumers();
    await this.app.ready();
    if (opts.relay) {
      this.relay.start();
      this.startWorkers();
    }
  }

  async listen(port: number, host = "0.0.0.0"): Promise<void> {
    await this.ready({ relay: true });
    await this.app.listen({ port, host });
  }

  async close(): Promise<void> {
    for (const w of this.workers) await w.stop();
    await this.relay.stop();
    await this.app.close();
    await this.bus.close();
    await this.db.close();
  }
}
