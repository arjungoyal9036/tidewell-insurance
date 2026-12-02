import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, validateEvent, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildQuotePolicyService, expirePolicies } from "../src/app.ts";
import { calculatePremium, roundHalfEven, type ProductSnapshot } from "../src/premium.ts";

const PRODUCT: ProductSnapshot = {
  productId: randomUUID(),
  name: "Home Standard",
  status: "active",
  version: 1,
  currency: "INR",
  bounds: { minSumInsured: 5_000_000, maxSumInsured: 200_000_000, minAge: 18, maxAge: 85, allowedTermMonths: [12, 24] },
  coverages: [
    { id: randomUUID(), code: "BUILDINGS", name: "Buildings", required: true, premium: 12_000 },
    { id: randomUUID(), code: "FLOOD", name: "Flood", required: false, premium: 9_000 },
  ],
  pricing: {
    baseRatePerThousand: 1.5,
    ageBands: [{ minAge: 18, maxAge: 85, factor: 1 }],
    termFactors: { "12": 1, "24": 0.95 },
    riskFactors: { floodZone: { no: 1, yes: 1.6 } },
  },
};

let rt: ServiceRuntime;
let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
const admin = testUser("admin", { userId: SEED_USERS.admin.id });
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });
const as = async (u: typeof admin) => ({ authorization: `Bearer ${await keys.sign(u)}` });

const productEvent = (p: ProductSnapshot) =>
  createEnvelope("customer-product", {
    eventType: "ProductUpdated",
    aggregateType: "Product",
    aggregateId: p.productId,
    aggregateVersion: p.version,
    actor: { id: "system", role: "system" },
    correlationId: "t",
    payload: { ...p, code: "HOME_STD", description: null, coverages: p.coverages.map((c) => ({ ...c, description: null })) },
  });

beforeAll(async () => {
  infra = testInfra();
  keys = await createTestKeys();
  rt = await buildQuotePolicyService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger });
  await rt.ready();
  for (const u of [admin, alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.publish(productEvent(PRODUCT));
  await infra.bus.drain();
});
afterAll(async () => rt.close());

const quoteBody = { productId: PRODUCT.productId, coverageCodes: ["BUILDINGS"], sumInsured: 10_000_000, termMonths: 12, age: 40, risk: { floodZone: "no" } };

async function newApprovedPolicy() {
  const q = await rt.app.inject({ method: "POST", url: "/v1/quotes", headers: await as(casey), payload: quoteBody });
  const p = await rt.app.inject({ method: "POST", url: `/v1/quotes/${q.json().id}/convert`, headers: await as(casey) });
  const id = p.json().id;
  await rt.app.inject({ method: "POST", url: `/v1/policies/${id}/submit`, headers: await as(casey) });
  await rt.app.inject({ method: "POST", url: `/v1/policies/${id}/approve`, headers: await as(admin) });
  return id as string;
}

const paymentSucceeded = (policyId: string) =>
  createEnvelope("payments-billing", {
    eventType: "PaymentSucceeded",
    aggregateType: "Payment",
    aggregateId: randomUUID(),
    aggregateVersion: 1,
    actor: { id: casey.userId, role: "client" },
    correlationId: "t",
    payload: { paymentId: randomUUID(), invoiceId: randomUUID(), policyId, clientId: casey.userId, amount: 1, currency: "INR", providerReference: "ref" },
  });

describe("premium calculation", () => {
  it("[AC-QUO-01] is deterministic and uses banker's rounding", () => {
    const inputs = { coverageCodes: ["BUILDINGS", "FLOOD"], sumInsured: 10_000_000, termMonths: 24, age: 40, risk: { floodZone: "yes" } };
    const a = calculatePremium(PRODUCT, inputs);
    expect(a).toEqual(calculatePremium(PRODUCT, inputs));
    // base 15000 × 1.6 = 24000, + 21000 coverages = 45000/yr; × 0.95 × 2 = 85500
    expect(a.annualPremium).toBe(45_000);
    expect(a.totalPremium).toBe(85_500);
    expect(roundHalfEven(2.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
  });
});

describe("quotes and policies", () => {
  it("[AC-QUO-01][AC-EVT-01] creates an auditable quote and the recalculation matches", async () => {
    const res = await rt.app.inject({ method: "POST", url: "/v1/quotes", headers: await as(casey), payload: quoteBody });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ clientId: casey.userId, totalPremium: 27_000, status: "open" });
    const v = await rt.app.inject({ url: `/v1/quotes/${res.json().id}/verification`, headers: await as(casey) });
    expect(v.json().matches).toBe(true);
    await rt.relay.flush();
    validateEvent(infra.bus.published.find((e) => e.aggregateId === res.json().id)!);
  });

  it("[AC-QUO-02] rejects invalid quote input", async () => {
    const res = await rt.app.inject({ method: "POST", url: "/v1/quotes", headers: await as(casey), payload: { ...quoteBody, coverageCodes: ["FLOOD"], sumInsured: 1 } });
    expect(res.statusCode).toBe(422);
    expect(res.json().errors.map((e: { path: string }) => e.path)).toEqual(expect.arrayContaining(["/coverageCodes", "/sumInsured"]));
  });

  it("[AC-AUTH-02] agents can quote only for assigned clients; clients cannot see others' quotes", async () => {
    const forCasey = await rt.app.inject({ method: "POST", url: "/v1/quotes", headers: await as(alex), payload: { ...quoteBody, clientId: casey.userId } });
    expect(forCasey.statusCode).toBe(201);
    const forCameron = await rt.app.inject({ method: "POST", url: "/v1/quotes", headers: await as(alex), payload: { ...quoteBody, clientId: cameron.userId } });
    expect(forCameron.statusCode).toBe(404);
    const peek = await rt.app.inject({ url: `/v1/quotes/${forCasey.json().id}`, headers: await as(cameron) });
    expect(peek.statusCode).toBe(404);
  });

  it("[AC-POL-01][AC-POL-03] full lifecycle to active on PaymentSucceeded; duplicates are harmless", async () => {
    const id = await newApprovedPolicy();
    const evt = paymentSucceeded(id);
    await infra.bus.publish(evt);
    infra.bus.redeliver(evt);
    await infra.bus.drain();
    const p = await rt.app.inject({ url: `/v1/policies/${id}`, headers: await as(casey) });
    expect(p.json()).toMatchObject({ status: "active", startDate: expect.any(String), endDate: expect.any(String) });
    expect(p.json().history.map((h: { to: string }) => h.to)).toEqual(["draft", "under_review", "approved", "active"]);
    await rt.relay.flush();
    const types = infra.bus.published.filter((e) => e.aggregateId === id).map((e) => e.eventType);
    expect(types).toEqual(["PolicySubmitted", "PolicyApproved", "PolicyActivated"]);
  });

  it("[AC-POL-01] invalid transitions and wrong roles are rejected", async () => {
    const id = await newApprovedPolicy();
    expect((await rt.app.inject({ method: "POST", url: `/v1/policies/${id}/submit`, headers: await as(casey) })).json().code).toBe("INVALID_TRANSITION");
    const q = await rt.app.inject({ method: "POST", url: "/v1/quotes", headers: await as(casey), payload: quoteBody });
    const p = await rt.app.inject({ method: "POST", url: `/v1/quotes/${q.json().id}/convert`, headers: await as(casey) });
    expect((await rt.app.inject({ method: "POST", url: `/v1/policies/${p.json().id}/approve`, headers: await as(casey) })).statusCode).toBe(403);
    expect((await rt.app.inject({ method: "POST", url: `/v1/quotes/${q.json().id}/convert`, headers: await as(casey) })).json().code).toBe("INVALID_STATE");
  });

  it("[AC-POL-03] payment for a cancelled policy triggers PolicyActivationFailed (compensation)", async () => {
    const id = await newApprovedPolicy();
    await rt.app.inject({ method: "POST", url: `/v1/policies/${id}/cancel`, headers: await as(casey), payload: { reason: "changed my mind" } });
    await infra.bus.publish(paymentSucceeded(id));
    await infra.bus.drain();
    await rt.relay.flush();
    expect(infra.bus.published.some((e) => e.eventType === "PolicyActivationFailed" && e.payload.policyId === id)).toBe(true);
  });

  it("expires active policies after their end date", async () => {
    const id = await newApprovedPolicy();
    await infra.bus.publish(paymentSucceeded(id));
    await infra.bus.drain();
    expect(await expirePolicies(infra.db, "2999-01-01")).toBeGreaterThan(0);
    expect((await rt.app.inject({ url: `/v1/policies/${id}`, headers: await as(admin) })).json().status).toBe("expired");
  });
});

describe("public estimate", () => {
  it("[AC-QUO-01] matches the real quote premium, needs no login and stores nothing", async () => {
    const before = (await infra.db.query("SELECT count(*)::int AS n FROM quotes")).rows[0]!.n;
    const res = await rt.app.inject({ method: "POST", url: "/v1/public/quote-estimates", payload: quoteBody });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ totalPremium: 27_000, monthlyEquivalent: 2_250 });
    expect((await infra.db.query("SELECT count(*)::int AS n FROM quotes")).rows[0]!.n).toBe(before);
    const bad = await rt.app.inject({ method: "POST", url: "/v1/public/quote-estimates", payload: { ...quoteBody, sumInsured: 1 } });
    expect(bad.statusCode).toBe(422);
  });
});
