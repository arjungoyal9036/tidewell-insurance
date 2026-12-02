import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_PRODUCTS, SEED_USERS, loadEventCatalog, validateEvent, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildCustomerProductService } from "../src/app.ts";
import { SEED_PRODUCT_DEFS, seedProducts } from "../src/seed.ts";
import { productProblems } from "../src/domain.ts";

let rt: ServiceRuntime;
let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;

const users = {
  admin: testUser("admin", { userId: SEED_USERS.admin.id }),
  alex: testUser("agent", { userId: SEED_USERS.agentAlex.id }),
  casey: testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: SEED_USERS.agentAlex.id }),
  cameron: testUser("client", { userId: SEED_USERS.clientCameron.id, assignedAgentId: SEED_USERS.agentAvery.id }),
};
const as = async (u: (typeof users)[keyof typeof users]) => ({ authorization: `Bearer ${await keys.sign(u)}` });

beforeAll(async () => {
  infra = testInfra();
  keys = await createTestKeys();
  rt = await buildCustomerProductService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger });
  await rt.ready();
  await seedProducts(infra.db);
  for (const u of Object.values(users)) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
});
afterAll(async () => rt.close());

describe("customers", () => {
  it("[AC-EVT-02] creates a profile from IdentityChanged exactly once, even when redelivered", async () => {
    infra.bus.redeliver(identityChanged(users.casey));
    await infra.bus.drain();
    const { rows } = await infra.db.query("SELECT count(*)::int AS n FROM customers WHERE id = $1", [users.casey.userId]);
    expect(rows[0]!.n).toBe(1);
  });

  it("[AC-AUTH-02] agents list only assigned clients; clients only themselves", async () => {
    const agentList = await rt.app.inject({ url: "/v1/customers", headers: await as(users.alex) });
    expect(agentList.json().items.map((c: { id: string }) => c.id)).toEqual([users.casey.userId]);
    const clientList = await rt.app.inject({ url: "/v1/customers", headers: await as(users.casey) });
    expect(clientList.json().page.total).toBe(1);
    const cross = await rt.app.inject({ url: `/v1/customers/${users.cameron.userId}`, headers: await as(users.alex) });
    expect(cross.statusCode).toBe(404);
  });

  it("[AC-AUTH-02][AC-EVT-01] assigned agent updates a profile; CustomerUpdated is published and audited", async () => {
    const res = await rt.app.inject({
      method: "PUT",
      url: `/v1/customers/${users.casey.userId}`,
      headers: await as(users.alex),
      payload: { fullName: "Casey Client", dateOfBirth: "1990-04-02", phone: "+1 555 0100", address: { line1: "1 Main St", city: "Springfield", postalCode: "12345", country: "US" } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ profileComplete: true, operationId: expect.any(String) });
    await rt.relay.flush();
    const evt = infra.bus.published.filter((e) => e.eventType === "CustomerUpdated" && e.aggregateId === users.casey.userId).at(-1)!;
    expect(() => validateEvent(evt)).not.toThrow();
    expect(evt.payload.profileComplete).toBe(true);
    const cross = await rt.app.inject({ method: "PUT", url: `/v1/customers/${users.cameron.userId}`, headers: await as(users.alex), payload: { fullName: "Hijack" } });
    expect(cross.statusCode).toBe(404);
  });

  it("validates age range", async () => {
    const res = await rt.app.inject({ method: "PUT", url: `/v1/customers/${users.casey.userId}`, headers: await as(users.casey), payload: { fullName: "C", dateOfBirth: "2020-01-01" } });
    expect(res.statusCode).toBe(422);
  });
});

describe("products", () => {
  const draft = { ...SEED_PRODUCT_DEFS.home, code: "HOME_DRAFT", status: "draft" as const };

  it("[AC-AUTH-01][AC-PRD-01] only admins create products", async () => {
    const res = await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.alex), payload: draft });
    expect(res.statusCode).toBe(403);
  });

  it("[AC-PRD-01][AC-ADM-01] admin changes bump version, publish ProductUpdated and are audited", async () => {
    const created = await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: draft });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const activated = await rt.app.inject({ method: "PATCH", url: `/v1/products/${id}/status`, headers: await as(users.admin), payload: { status: "active" } });
    expect(activated.json()).toMatchObject({ version: 2, status: "active" });
    await rt.relay.flush();
    const evts = infra.bus.published.filter((e) => e.aggregateId === id);
    expect(evts.map((e) => e.aggregateVersion)).toEqual([1, 2]);
    evts.forEach((e) => validateEvent(e));
    const audit = await infra.db.query("SELECT action FROM audit_log WHERE resource_id = $1 ORDER BY occurred_at", [id]);
    expect(audit.rows.map((r) => r.action)).toEqual(["product.create", "product.status.change"]);
    const dup = await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: draft });
    expect(dup.statusCode).toBe(409);
  });

  it("[AC-PRD-01] clients see only active products", async () => {
    await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: { ...draft, code: "HIDDEN_ONE" } });
    const list = await rt.app.inject({ url: "/v1/products?status=draft", headers: await as(users.casey) });
    expect(list.json().items.every((p: { status: string }) => p.status === "active")).toBe(true);
    const seeded = await rt.app.inject({ url: `/v1/products/${SEED_PRODUCTS.home}`, headers: await as(users.casey) });
    expect(seeded.json().coverages).toHaveLength(3);
  });

  it("[AC-API-01] products list paginates and rejects unknown sort fields", async () => {
    const page = await rt.app.inject({ url: "/v1/products?limit=2&sort=name:desc", headers: await as(users.admin) });
    expect(page.json().items).toHaveLength(2);
    expect(page.json().page.total).toBeGreaterThanOrEqual(3);
    expect((await rt.app.inject({ url: "/v1/products?sort=pricing:asc", headers: await as(users.admin) })).statusCode).toBe(400);
  });

  it("rejects products whose age bands leave gaps", () => {
    const bad = { ...SEED_PRODUCT_DEFS.life, pricing: { ...SEED_PRODUCT_DEFS.life.pricing, ageBands: [{ minAge: 18, maxAge: 30, factor: 1 }] } };
    expect(productProblems(bad).map((e) => e.path)).toContain("/pricing/ageBands");
    expect(productProblems(SEED_PRODUCT_DEFS.home)).toEqual([]);
  });

  it("[AC-PRD-02] products carry policy wording: validated, published in ProductUpdated, kept when a PUT omits it", async () => {
    const product = { ...draft, code: "HOME_WORDING" };
    const dupRef = { ...product, clauses: [product.clauses![0]!, product.clauses![0]!] };
    expect((await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: dupRef })).statusCode).toBe(422);
    const badCoverage = { ...product, clauses: [{ ...product.clauses![0]!, coverageCode: "NOPE" }] };
    expect((await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: badCoverage })).statusCode).toBe(422);
    const badRef = { ...product, clauses: [{ ...product.clauses![0]!, ref: "e1; DROP" }] };
    expect((await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: badRef })).statusCode).toBe(400);

    const created = await rt.app.inject({ method: "POST", url: "/v1/products", headers: await as(users.admin), payload: product });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    expect(created.json().clauses).toHaveLength(product.clauses!.length);
    const { clauses: _omitted, ...withoutClauses } = product;
    const updated = await rt.app.inject({ method: "PUT", url: `/v1/products/${id}`, headers: await as(users.admin), payload: { ...withoutClauses, name: "Home Wording v2" } });
    expect(updated.json()).toMatchObject({ version: 2, name: "Home Wording v2" });
    expect(updated.json().clauses).toHaveLength(product.clauses!.length);

    await rt.relay.flush();
    const evts = infra.bus.published.filter((e) => e.aggregateId === id);
    evts.forEach((e) => validateEvent(e));
    expect((evts.at(-1)!.payload as { clauses: unknown[] }).clauses).toHaveLength(product.clauses!.length);
  });

  it("[AC-PRD-02] seeding backfills wording once onto seed products that predate it", async () => {
    await infra.db.query("UPDATE products SET clauses = '[]'::jsonb WHERE id = $1", [SEED_PRODUCTS.auto]);
    const before = (await infra.db.query("SELECT version FROM products WHERE id = $1", [SEED_PRODUCTS.auto])).rows[0]!.version;
    await seedProducts(infra.db);
    await seedProducts(infra.db);
    const after = (await infra.db.query("SELECT version, clauses FROM products WHERE id = $1", [SEED_PRODUCTS.auto])).rows[0]!;
    expect(after.version).toBe(before + 1);
    expect(after.clauses).toHaveLength(SEED_PRODUCT_DEFS.auto.clauses!.length);
  });

  it("contract: consumes exactly the events the catalog lists for customer-product", () => {
    const expected = Object.entries(loadEventCatalog()).filter(([, v]) => v.consumers.includes("customer-product")).map(([k]) => k).sort();
    expect(rt.consumedEventTypes()).toEqual(expected);
  });
});

describe("public catalog", () => {
  it("lists only active products without authentication", async () => {
    const res = await rt.app.inject("/v1/public/products");
    expect(res.statusCode).toBe(200);
    expect(res.json().items.length).toBeGreaterThanOrEqual(3);
    expect(res.json().items.every((p: { status: string }) => p.status === "active")).toBe(true);
  });
});
