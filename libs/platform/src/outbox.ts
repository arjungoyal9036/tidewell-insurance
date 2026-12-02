import type { Logger } from "pino";
import type { Db, Queryable } from "./db.ts";
import {
  createEnvelope,
  validateEvent,
  type EventBus,
  type EventEnvelope,
  type EventHandler,
  type NewEvent,
  type ServiceName,
} from "./events.ts";

/**
 * Writes an event to the outbox inside the caller's transaction (AC-EVT-04). The envelope is validated against the
 * contract first, so an invalid event aborts the business transaction instead of reaching consumers (AC-EVT-01).
 */
export async function enqueueEvent<P>(q: Queryable, producer: ServiceName, e: NewEvent<P>): Promise<EventEnvelope<P>> {
  const env = createEnvelope(producer, e);
  validateEvent(env);
  await q.query("INSERT INTO outbox (event_id, event_type, envelope) VALUES ($1, $2, $3)", [
    env.eventId,
    env.eventType,
    JSON.stringify(env),
  ]);
  return env;
}

export class OutboxRelay {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | undefined;
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly log: Logger;
  private readonly intervalMs: number;

  constructor(db: Db, bus: EventBus, log: Logger, intervalMs = 250) {
    this.db = db;
    this.bus = bus;
    this.log = log;
    this.intervalMs = intervalMs;
  }

  /** Publishes pending events in creation order. Stops at the first failure to preserve per-producer ordering. */
  flush(): Promise<number> {
    this.running ??= this.doFlush().finally(() => (this.running = undefined));
    return this.running;
  }

  private async doFlush(): Promise<number> {
    let total = 0;
    for (;;) {
      const sent = await this.db.tx(async (q) => {
        const { rows } = await q.query<{ event_id: string; envelope: EventEnvelope | string }>(
          `SELECT event_id, envelope FROM outbox WHERE published_at IS NULL
           ORDER BY seq LIMIT 100 FOR UPDATE SKIP LOCKED`,
        );
        let n = 0;
        for (const row of rows) {
          const env = typeof row.envelope === "string" ? JSON.parse(row.envelope) : row.envelope;
          try {
            await this.bus.publish(env);
          } catch (err) {
            await q.query("UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE event_id = $1", [
              row.event_id,
              String(err).slice(0, 500),
            ]);
            this.log.warn({ err, eventId: row.event_id }, "outbox publish failed; will retry");
            return -1;
          }
          await q.query("UPDATE outbox SET published_at = now(), attempts = attempts + 1 WHERE event_id = $1", [
            row.event_id,
          ]);
          n++;
        }
        return n;
      });
      if (sent <= 0) return total;
      total += sent;
    }
  }

  async pendingCount(): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL",
    );
    return rows[0]?.n ?? 0;
  }

  start(): void {
    const tick = async () => {
      try {
        await this.flush();
      } catch (err) {
        this.log.error({ err }, "outbox relay error");
      }
      this.timer = setTimeout(tick, this.intervalMs);
    };
    this.timer = setTimeout(tick, this.intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }
}

/**
 * Wraps a handler so each (consumer, eventId) is processed exactly once in effect (AC-EVT-02): the dedupe row and
 * the handler's writes commit atomically; a failure rolls both back so the broker's retry re-runs it.
 */
export function idempotentHandler(
  db: Db,
  consumer: string,
  handler: (e: EventEnvelope, q: Queryable) => Promise<void>,
): EventHandler {
  return async (e) => {
    validateEvent(e);
    await db.tx(async (q) => {
      const ins = await q.query(
        `INSERT INTO processed_events (consumer, event_id, event_type) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING event_id`,
        [consumer, e.eventId, e.eventType],
      );
      if (ins.rows.length === 0) return;
      await handler(e, q);
    });
  };
}
