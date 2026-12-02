import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db, Queryable } from "./db.ts";
import { AppError, conflict } from "./errors.ts";
import { requirePrincipal } from "./http.ts";
import { stableStringify } from "./stable-json.ts";

const KEY = /^[A-Za-z0-9_\-:.]{8,128}$/;

/**
 * Executes `fn` at most once per (actor, scope, Idempotency-Key) (AC-PAY-01).
 *  - same key + same body → stored response replayed with `Idempotent-Replayed: true`
 *  - same key + different body → 422 IDEMPOTENCY_KEY_REUSED
 *  - same key while first request in flight → 409 CONFLICT
 * `fn` receives a transaction; its writes and the stored response commit together.
 */
export async function withIdempotency<T extends object>(
  db: Db,
  req: FastifyRequest,
  reply: FastifyReply,
  scope: string,
  fn: (q: Queryable) => Promise<{ status: number; body: T }>,
): Promise<T> {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !KEY.test(key)) {
    throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header (8-128 chars) is required");
  }
  const actorId = requirePrincipal(req).userId;
  const hash = createHash("sha256").update(stableStringify(req.body ?? {})).digest("hex");

  const claimed = await db.query(
    `INSERT INTO idempotency_keys (actor_id, idem_key, scope, request_hash, status)
     VALUES ($1, $2, $3, $4, 'in_progress') ON CONFLICT DO NOTHING RETURNING idem_key`,
    [actorId, key, scope, hash],
  );
  if (claimed.rows.length === 0) {
    const { rows } = await db.query(
      "SELECT request_hash, status, response_status, response_body FROM idempotency_keys WHERE actor_id=$1 AND scope=$2 AND idem_key=$3",
      [actorId, scope, key],
    );
    const prior = rows[0]!;
    if (prior.request_hash !== hash) {
      throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different request");
    }
    if (prior.status !== "completed") throw conflict("A request with this Idempotency-Key is still in progress");
    reply.header("idempotent-replayed", "true");
    reply.status(prior.response_status);
    return prior.response_body as T;
  }

  try {
    const result = await db.tx(async (q) => {
      const out = await fn(q);
      await q.query(
        `UPDATE idempotency_keys SET status='completed', response_status=$4, response_body=$5
         WHERE actor_id=$1 AND scope=$2 AND idem_key=$3`,
        [actorId, scope, key, out.status, JSON.stringify(out.body)],
      );
      return out;
    });
    reply.status(result.status);
    return result.body;
  } catch (err) {
    // Business failure: release the key so the client can retry with the same key once the cause is fixed.
    await db.query("DELETE FROM idempotency_keys WHERE actor_id=$1 AND scope=$2 AND idem_key=$3 AND status='in_progress'", [
      actorId,
      scope,
      key,
    ]);
    throw err;
  }
}
