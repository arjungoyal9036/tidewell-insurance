import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ServiceRuntime,
  enqueueEvent,
  applyIdentityChanged,
  ctx,
  requireRole,
  writeAudit,
  withIdempotency,
  authorizeClientAccess,
  listQuerySchema,
  parseList,
  pageQuery,
  Where,
  clientScope,
  ContractViolation,
  splitSql,
  type EventEnvelope,
} from "../src/index.ts";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "../src/testing.ts";

let keys: TestKeys;
let rt: ServiceRuntime;
let infra: ReturnType<typeof testInfra>;

async function buildRuntime() {
  infra = testInfra();
  keys ??= await createTestKeys();
  const r = new ServiceRuntime({
    service: "claims",
    db: infra.db,
    bus: infra.bus,
    verifier: keys.verifier,
    logger: infra.logger,
    migrations: [
      { name: "001_items.sql", sql: "CREATE TABLE items (id uuid PRIMARY KEY, client_id uuid NOT NULL, name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());" },
    ],
  });
  await r.init();
  r.on("IdentityChanged", async (e, q) => {
    await applyIdentityChanged(q, e);
  });
  r.app.get("/v1/items/:id", async (req) => {
    const { principal } = ctx(req);
    const { rows } = await r.db.query("SELECT * FROM items WHERE id = $1", [(req.params as { id: string }).id]);
    if (!rows[0]) throw new Error("missing");
    await authorizeClientAccess(r.db, principal, rows[0].client_id, "Item");
    return rows[0];
  });
  r.app.get("/v1/items", { schema: { querystring: listQuerySchema({ name: { type: "string" } }) } }, async (req) => {
    const { principal } = ctx(req);
    const qs = req.query as { name?: string; limit?: number; offset?: number; sort?: string };
    const where = new Where().add("name = ?", qs.name).addRaw((p) => clientScope(principal, "client_id", p));
    return pageQuery(r.db, { from: "items", where, list: parseList(qs, { name: "name", createdAt: "created_at" }, "name:asc"), map: (x) => x });
  });
  r.app.post("/v1/admin-only", async (req) => {
    requireRole(req, "admin");
    return { ok: true };
  });
  r.app.post("/v1/charges", async (req, reply) =>
    withIdempotency(r.db, req, reply, "charges", async (q) => {
      const id = randomUUID();
      await q.query("INSERT INTO items (id, client_id, name) VALUES ($1, $2, 'charge')", [id, req.principal!.userId]);
      return { status: 201, body: { id } };
    }),
  );
  await r.ready();
  return r;
}

beforeEach(async () => {
  rt = await buildRuntime();
});
afterEach(async () => {
  await rt.close();
});

const bearer = async (u: { userId: string; role: "client" | "agent" | "admin" }) => ({
  authorization: `Bearer ${await keys.sign(u)}`,
});

describe("platform runtime", () => {
  it("[AC-OBS-02] exposes liveness, readiness and metrics", async () => {
    expect((await rt.app.inject("/health/live")).statusCode).toBe(200);
    const ready = await rt.app.inject("/health/ready");
    expect(ready.json()).toMatchObject({ status: "ready", checks: { database: "ok", eventBus: "ok" } });
    const metrics = await rt.app.inject("/metrics");
    expect(metrics.body).toContain("http_request_duration_seconds");
    expect(metrics.body).toContain("outbox_pending_events");
  });

  it("[AC-AUTH-01] rejects missing and invalid tokens with stable problem+json", async () => {
    const res = await rt.app.inject("/v1/items");
    expect(res.statusCode).toBe(401);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.json()).toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    const bad = await rt.app.inject({ url: "/v1/items", headers: { authorization: "Bearer nope" } });
    expect(bad.json().code).toBe("UNAUTHENTICATED");
    const otherKeys = await createTestKeys();
    const forged = await otherKeys.sign({ userId: randomUUID(), role: "admin" });
    expect((await rt.app.inject({ url: "/v1/items", headers: { authorization: `Bearer ${forged}` } })).statusCode).toBe(401);
  });

  it("[AC-AUTH-01][AC-ADM-01] forbids wrong role and audits the denial", async () => {
    const client = testUser("client");
    const res = await rt.app.inject({ method: "POST", url: "/v1/admin-only", headers: await bearer(client) });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
    const audit = await rt.db.query("SELECT * FROM audit_log WHERE actor_id = $1", [client.userId]);
    expect(audit.rows[0]).toMatchObject({ outcome: "denied", action: "POST /v1/admin-only" });
  });

  it("[AC-OBS-01] echoes a supplied correlation id and generates one otherwise", async () => {
    const id = randomUUID();
    const res = await rt.app.inject({ url: "/health/live", headers: { "x-correlation-id": id } });
    expect(res.headers["x-correlation-id"]).toBe(id);
    expect((await rt.app.inject("/health/live")).headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("[AC-AUTH-03] rejects tokens of suspended accounts once IdentityChanged is consumed", async () => {
    const client = testUser("client");
    const headers = await bearer(client);
    await rt.bus.publish(identityChanged(client, 1));
    await infra.bus.drain();
    expect((await rt.app.inject({ url: "/v1/items", headers })).statusCode).toBe(200);
    await rt.bus.publish(identityChanged({ ...client, status: "suspended" }, 2, "status_changed"));
    await infra.bus.drain();
    const res = await rt.app.inject({ url: "/v1/items", headers });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("ACCOUNT_INACTIVE");
  });

  it("[AC-AUTH-02] scopes lists and hides other clients' resources as 404", async () => {
    const agent = testUser("agent");
    const mine = testUser("client", { assignedAgentId: agent.userId });
    const other = testUser("client");
    for (const u of [agent, mine, other]) await rt.bus.publish(identityChanged(u));
    await infra.bus.drain();
    const mineItem = randomUUID();
    const otherItem = randomUUID();
    await rt.db.query("INSERT INTO items (id, client_id, name) VALUES ($1,$2,'a'),($3,$4,'b')", [mineItem, mine.userId, otherItem, other.userId]);

    const agentList = await rt.app.inject({ url: "/v1/items", headers: await bearer(agent) });
    expect(agentList.json().items.map((i: { id: string }) => i.id)).toEqual([mineItem]);
    expect((await rt.app.inject({ url: `/v1/items/${mineItem}`, headers: await bearer(agent) })).statusCode).toBe(200);
    const denied = await rt.app.inject({ url: `/v1/items/${otherItem}`, headers: await bearer(agent) });
    expect(denied.statusCode).toBe(404);
    expect((await rt.app.inject({ url: `/v1/items/${otherItem}`, headers: await bearer(mine) })).statusCode).toBe(404);
    expect((await rt.app.inject({ url: `/v1/items/${otherItem}`, headers: await bearer(testUser("admin")) })).statusCode).toBe(200);
    const audits = await rt.db.query("SELECT count(*)::int AS n FROM audit_log WHERE outcome = 'denied'");
    expect(audits.rows[0]!.n).toBe(2);
  });

  it("[AC-API-01] paginates with totals, validates sort allowlist and limits", async () => {
    const admin = testUser("admin");
    for (let i = 0; i < 25; i++) {
      await rt.db.query("INSERT INTO items (id, client_id, name) VALUES ($1,$2,$3)", [randomUUID(), randomUUID(), `n${String(i).padStart(2, "0")}`]);
    }
    const p2 = await rt.app.inject({ url: "/v1/items?limit=10&offset=10&sort=name:desc", headers: await bearer(admin) });
    expect(p2.json().page).toEqual({ limit: 10, offset: 10, total: 25 });
    expect(p2.json().items[0].name).toBe("n14");
    const badSort = await rt.app.inject({ url: "/v1/items?sort=secret:asc", headers: await bearer(admin) });
    expect(badSort.statusCode).toBe(400);
    expect(badSort.json().code).toBe("VALIDATION_FAILED");
    expect((await rt.app.inject({ url: "/v1/items?limit=500", headers: await bearer(admin) })).statusCode).toBe(400);
    expect((await rt.app.inject({ url: "/v1/items?unknown=1", headers: await bearer(admin) })).statusCode).toBe(400);
  });

  it("[AC-ADM-01] audit log is append-only at the database level", async () => {
    await writeAudit(rt.db, { actorId: "a", actorRole: "admin", action: "x", resourceType: "t", outcome: "success", correlationId: "c" });
    await expect(rt.db.query("UPDATE audit_log SET action = 'tampered'")).rejects.toThrow(/append-only/);
    await expect(rt.db.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
  });

  it("[AC-ADM-02] audit logs are admin-only", async () => {
    expect((await rt.app.inject({ url: "/v1/audit-logs", headers: await bearer(testUser("agent")) })).statusCode).toBe(403);
    expect((await rt.app.inject({ url: "/v1/audit-logs", headers: await bearer(testUser("admin")) })).statusCode).toBe(200);
  });

  it("[AC-PAY-01] idempotency: replays response, rejects reused key with different body", async () => {
    const client = testUser("client");
    const headers = { ...(await bearer(client)), "idempotency-key": "key-12345678" };
    const a = await rt.app.inject({ method: "POST", url: "/v1/charges", headers, payload: { amount: 1 } });
    const b = await rt.app.inject({ method: "POST", url: "/v1/charges", headers, payload: { amount: 1 } });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.json()).toEqual(a.json());
    expect(b.headers["idempotent-replayed"]).toBe("true");
    const n = await rt.db.query("SELECT count(*)::int AS n FROM items WHERE name = 'charge'");
    expect(n.rows[0]!.n).toBe(1);
    const c = await rt.app.inject({ method: "POST", url: "/v1/charges", headers, payload: { amount: 2 } });
    expect(c.statusCode).toBe(422);
    expect(c.json().code).toBe("IDEMPOTENCY_KEY_REUSED");
    const missing = await rt.app.inject({ method: "POST", url: "/v1/charges", headers: await bearer(client), payload: {} });
    expect(missing.json().code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });
});

describe("events: outbox, inbox, retries", () => {
  const anEvent = () => identityChanged(testUser("client"));

  it("[AC-EVT-01][AC-EVT-04] outbox validates contracts and rolls back with the business transaction", async () => {
    const id = randomUUID();
    await expect(
      rt.db.tx(async (q) => {
        await q.query("INSERT INTO items (id, client_id, name) VALUES ($1,$2,'x')", [id, randomUUID()]);
        await enqueueEvent(q, "claims", {
          eventType: "ClaimPaid",
          aggregateType: "Claim",
          aggregateId: randomUUID(),
          aggregateVersion: 1,
          actor: { id: "u", role: "admin" },
          correlationId: "c",
          payload: { claimId: "not-a-uuid" },
        });
      }),
    ).rejects.toBeInstanceOf(ContractViolation);
    expect((await rt.db.query("SELECT * FROM items WHERE id = $1", [id])).rows).toHaveLength(0);
    expect(await rt.relay.pendingCount()).toBe(0);
  });

  it("[AC-EVT-04] relay publishes outbox rows in order exactly once", async () => {
    const u = testUser("agent");
    await rt.db.tx(async (q) => {
      for (let v = 1; v <= 3; v++) {
        await enqueueEvent(q, "claims", {
          eventType: "IdentityChanged",
          aggregateType: "User",
          aggregateId: u.userId,
          aggregateVersion: v,
          actor: { id: "system", role: "system" },
          correlationId: "c",
          payload: identityChanged(u).payload,
        });
      }
    });
    expect(await rt.relay.flush()).toBe(3);
    expect(await rt.relay.flush()).toBe(0);
    expect(infra.bus.published.map((e) => e.aggregateVersion)).toEqual([1, 2, 3]);
  });

  it("[AC-EVT-02] duplicate and out-of-order deliveries are harmless", async () => {
    const u = testUser("client");
    const v2 = identityChanged({ ...u, displayName: "Second" }, 2, "updated");
    const v1 = identityChanged({ ...u, displayName: "First" }, 1);
    await rt.bus.publish(v2);
    await rt.bus.publish(v1);
    infra.bus.redeliver(v2);
    await infra.bus.drain();
    const { rows } = await rt.db.query("SELECT display_name, version FROM principals WHERE user_id = $1", [u.userId]);
    expect(rows).toEqual([{ display_name: "Second", version: 2 }]);
    const processed = await rt.db.query("SELECT count(*)::int AS n FROM processed_events WHERE event_id = $1", [v2.eventId]);
    expect(processed.rows[0]!.n).toBe(1);
  });

  it("[AC-EVT-03] failing handlers are retried with backoff then dead-lettered", async () => {
    let calls = 0;
    await infra.bus.subscribe("flaky", ["IdentityChanged"], async () => {
      calls++;
      throw new Error("boom");
    });
    let eventual = 0;
    await infra.bus.subscribe("recovers", ["IdentityChanged"], async () => {
      eventual++;
      if (eventual < 3) throw new Error("transient");
    });
    const e = anEvent();
    await infra.bus.publish(e);
    await infra.bus.drain();
    expect(calls).toBe(5);
    expect(eventual).toBe(3);
    expect(infra.bus.deadLetters).toHaveLength(1);
    expect(infra.bus.deadLetters[0]).toMatchObject({ consumer: "flaky", attempts: 5 });
  });

  it("consumer rejects events violating the contract (dead-lettered, not applied)", async () => {
    const bad = { ...identityChanged(testUser("client")), payload: { userId: "x" } };
    await rt.bus.publish(bad as EventEnvelope);
    await infra.bus.drain();
    expect(infra.bus.deadLetters.some((d) => d.consumer === "claims")).toBe(true);
  });
});

describe("sql splitting", () => {
  it("keeps $$ function bodies intact", () => {
    const parts = splitSql("CREATE TABLE a(x int); CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; -- c;\nSELECT ';'");
    expect(parts).toHaveLength(3);
    expect(parts[1]).toContain("RETURN 1; END;");
  });
});
