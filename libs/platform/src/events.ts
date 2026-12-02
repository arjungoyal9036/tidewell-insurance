import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import amqp from "amqplib";
import type { Logger } from "pino";

export type ServiceName =
  | "identity-access"
  | "customer-product"
  | "quote-policy"
  | "claims"
  | "payments-billing"
  | "notification-document";

export type ActorRole = "client" | "agent" | "admin" | "system";

export interface Actor {
  id: string;
  role: ActorRole;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface EventEnvelope<P = any> {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  occurredAt: string;
  producer: ServiceName;
  actor: Actor;
  correlationId: string;
  causationId?: string;
  payload: P;
}

export interface NewEvent<P> {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  actor: Actor;
  correlationId: string;
  causationId?: string;
  payload: P;
}

export function createEnvelope<P>(producer: ServiceName, e: NewEvent<P>): EventEnvelope<P> {
  const env: EventEnvelope<P> = {
    eventId: randomUUID(),
    eventType: e.eventType,
    schemaVersion: 1,
    aggregateType: e.aggregateType,
    aggregateId: e.aggregateId,
    aggregateVersion: e.aggregateVersion,
    occurredAt: new Date().toISOString(),
    producer,
    actor: e.actor,
    correlationId: e.correlationId,
    payload: e.payload,
  };
  if (e.causationId) env.causationId = e.causationId;
  return env;
}

// ---------------------------------------------------------------------------------------------------------------
// Contract validation (AC-EVT-01): producers validate before writing to the outbox, consumers before handling.

const CONTRACTS_DIR = fileURLToPath(new URL("../../../contracts/events/v1/", import.meta.url));

export interface CatalogEntry {
  producer: ServiceName;
  aggregateType: string;
  schema: string;
  consumers: ServiceName[];
}

export function loadEventCatalog(): Record<string, CatalogEntry> {
  return JSON.parse(fs.readFileSync(CONTRACTS_DIR + "index.json", "utf8")).events;
}

type ValidateFn = ((data: unknown) => boolean) & { errors?: { instancePath: string; message?: string }[] | null };
let validators: { envelope: ValidateFn; payloads: Map<string, ValidateFn> } | undefined;

function getValidators() {
  if (validators) return validators;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  const read = (f: string) => JSON.parse(fs.readFileSync(CONTRACTS_DIR + f, "utf8"));
  const envelope = ajv.compile(read("envelope.schema.json")) as ValidateFn;
  const payloads = new Map<string, ValidateFn>();
  for (const [type, entry] of Object.entries(loadEventCatalog())) {
    payloads.set(type, ajv.compile(read(entry.schema)) as ValidateFn);
  }
  validators = { envelope, payloads };
  return validators;
}

export class ContractViolation extends Error {}

export function validateEvent(e: EventEnvelope): void {
  const v = getValidators();
  const fmt = (fn: ValidateFn) => (fn.errors ?? []).map((x) => `${x.instancePath || "/"} ${x.message}`).join("; ");
  if (!v.envelope(e)) throw new ContractViolation(`Invalid envelope for ${e.eventType}: ${fmt(v.envelope)}`);
  const p = v.payloads.get(e.eventType);
  if (!p) throw new ContractViolation(`Unknown event type ${e.eventType} (not in contracts/events/v1/index.json)`);
  if (!p(e.payload)) throw new ContractViolation(`Invalid ${e.eventType} payload: ${fmt(p)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Bus

export type EventHandler = (e: EventEnvelope) => Promise<void>;

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  factor: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 500, factor: 2 };

export const backoffDelay = (policy: RetryPolicy, attempt: number) =>
  policy.baseDelayMs * Math.pow(policy.factor, attempt - 1);

export interface DeadLetter {
  consumer: string;
  event: EventEnvelope;
  error: string;
  attempts: number;
}

export interface EventBus {
  publish(e: EventEnvelope): Promise<void>;
  subscribe(consumer: string, eventTypes: string[], handler: EventHandler): Promise<void>;
  isHealthy(): boolean;
  close(): Promise<void>;
}

/**
 * In-process bus with the same semantics as the RabbitMQ adapter: per-consumer delivery, at-least-once,
 * exponential-backoff retries, dead-lettering. `drain()` lets tests wait for quiescence deterministically.
 */
export class MemoryBus implements EventBus {
  readonly deadLetters: DeadLetter[] = [];
  readonly published: EventEnvelope[] = [];
  private readonly subs: { consumer: string; types: Set<string>; handler: EventHandler }[] = [];
  private readonly inflight = new Set<Promise<void>>();
  private readonly retry: RetryPolicy;

  constructor(retry: Partial<RetryPolicy> = {}) {
    this.retry = { ...DEFAULT_RETRY, baseDelayMs: 5, ...retry };
  }

  async publish(e: EventEnvelope): Promise<void> {
    const wire = JSON.stringify(e);
    this.published.push(JSON.parse(wire));
    for (const s of this.subs) {
      if (s.types.has(e.eventType)) this.track(this.deliver(s, JSON.parse(wire), 1));
    }
  }

  /** Re-deliver an already-published event (simulates broker redelivery in tests). */
  redeliver(e: EventEnvelope): void {
    for (const s of this.subs) if (s.types.has(e.eventType)) this.track(this.deliver(s, structuredClone(e), 1));
  }

  async subscribe(consumer: string, eventTypes: string[], handler: EventHandler): Promise<void> {
    this.subs.push({ consumer, types: new Set(eventTypes), handler });
  }

  private track(p: Promise<void>) {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  private async deliver(
    s: { consumer: string; handler: EventHandler },
    e: EventEnvelope,
    attempt: number,
  ): Promise<void> {
    await new Promise((r) => setImmediate(r));
    try {
      await s.handler(e);
    } catch (err) {
      if (attempt >= this.retry.maxAttempts) {
        this.deadLetters.push({ consumer: s.consumer, event: e, error: String(err), attempts: attempt });
        return;
      }
      await new Promise((r) => setTimeout(r, backoffDelay(this.retry, attempt)));
      await this.deliver(s, e, attempt + 1);
    }
  }

  /** Resolves when no deliveries are in flight. */
  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  isHealthy() {
    return true;
  }
  async close() {
    await this.drain();
  }
}

export const EXCHANGE = "insurance.events";

/**
 * RabbitMQ adapter. Topology per consumer service:
 *   q.<consumer>        durable, bound to insurance.events with routing key = eventType
 *   q.<consumer>.retry  holds failed messages for `expiration` ms, then dead-letters back to q.<consumer>
 *   q.<consumer>.dlq    terminal dead-letter queue (monitored, replayable — see docs/runbook.md)
 */
export class RabbitBus implements EventBus {
  private conn: amqp.ChannelModel | undefined;
  private ch: amqp.ConfirmChannel | undefined;
  private healthy = false;
  private closing = false;
  private readonly subs: { consumer: string; eventTypes: string[]; handler: EventHandler }[] = [];
  private readonly url: string;
  private readonly log: Logger;
  private readonly retry: RetryPolicy;

  constructor(url: string, log: Logger, retry: RetryPolicy = DEFAULT_RETRY) {
    this.url = url;
    this.log = log;
    this.retry = retry;
  }

  async connect(): Promise<void> {
    let attempt = 0;
    for (;;) {
      try {
        this.conn = await amqp.connect(this.url);
        this.ch = await this.conn.createConfirmChannel();
        await this.ch.assertExchange(EXCHANGE, "topic", { durable: true });
        // Declare every consumer queue + binding from the contract catalog up front, so events published before a
        // consumer service has started are queued rather than dropped.
        for (const [type, entry] of Object.entries(loadEventCatalog())) {
          for (const consumer of entry.consumers) {
            await this.ch.assertQueue(`q.${consumer}`, { durable: true });
            await this.ch.bindQueue(`q.${consumer}`, EXCHANGE, type);
          }
        }
        await this.ch.prefetch(16);
        this.conn.on("close", () => this.onClose());
        this.conn.on("error", (err) => this.log.error({ err }, "amqp connection error"));
        for (const s of this.subs) await this.bind(s);
        this.healthy = true;
        this.log.info("connected to event broker");
        return;
      } catch (err) {
        attempt++;
        const delay = Math.min(30_000, 500 * 2 ** attempt);
        this.log.warn({ err, attempt, delay }, "broker connection failed, retrying");
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  private onClose() {
    this.healthy = false;
    if (this.closing) return;
    this.log.error("broker connection closed, reconnecting");
    void this.connect();
  }

  async publish(e: EventEnvelope): Promise<void> {
    if (!this.ch || !this.healthy) throw new Error("event broker unavailable");
    this.ch.publish(EXCHANGE, e.eventType, Buffer.from(JSON.stringify(e)), {
      persistent: true,
      contentType: "application/json",
      messageId: e.eventId,
      type: e.eventType,
      correlationId: e.correlationId,
      timestamp: Math.floor(Date.parse(e.occurredAt) / 1000),
    });
    await this.ch.waitForConfirms();
  }

  async subscribe(consumer: string, eventTypes: string[], handler: EventHandler): Promise<void> {
    const s = { consumer, eventTypes, handler };
    this.subs.push(s);
    if (this.ch) await this.bind(s);
  }

  private async bind(s: { consumer: string; eventTypes: string[]; handler: EventHandler }) {
    const ch = this.ch!;
    const q = `q.${s.consumer}`;
    await ch.assertQueue(q, { durable: true });
    await ch.assertQueue(`${q}.retry`, { durable: true, deadLetterExchange: "", deadLetterRoutingKey: q });
    await ch.assertQueue(`${q}.dlq`, { durable: true });
    for (const t of s.eventTypes) await ch.bindQueue(q, EXCHANGE, t);
    await ch.consume(q, (msg) => {
      if (!msg) return;
      void this.handle(s, msg);
    });
  }

  private async handle(s: { consumer: string; handler: EventHandler }, msg: amqp.ConsumeMessage) {
    const ch = this.ch!;
    const attempt = Number(msg.properties.headers?.["x-attempt"] ?? 1);
    try {
      const e = JSON.parse(msg.content.toString("utf8")) as EventEnvelope;
      await s.handler(e);
      ch.ack(msg);
    } catch (err) {
      const q = `q.${s.consumer}`;
      const headers = { ...msg.properties.headers, "x-attempt": attempt + 1, "x-last-error": String(err).slice(0, 500) };
      const opts = { persistent: true, contentType: "application/json", messageId: msg.properties.messageId, headers };
      if (attempt >= this.retry.maxAttempts) {
        ch.sendToQueue(`${q}.dlq`, msg.content, { ...opts, headers: { ...headers, "x-death-reason": "max_attempts" } });
        this.log.error({ err, consumer: s.consumer, messageId: msg.properties.messageId }, "event dead-lettered");
      } else {
        ch.sendToQueue(`${q}.retry`, msg.content, { ...opts, expiration: String(backoffDelay(this.retry, attempt)) });
        this.log.warn({ err, consumer: s.consumer, attempt }, "event handler failed, scheduled retry");
      }
      await ch.waitForConfirms().catch(() => undefined);
      ch.ack(msg);
    }
  }

  isHealthy() {
    return this.healthy;
  }

  async close() {
    this.closing = true;
    await this.ch?.close().catch(() => undefined);
    await this.conn?.close().catch(() => undefined);
  }
}
