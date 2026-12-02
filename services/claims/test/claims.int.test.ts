import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, validateEvent, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildClaimsService } from "../src/app.ts";

let rt: ServiceRuntime;
let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
const admin = testUser("admin", { userId: SEED_USERS.admin.id });
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });
const as = async (u: typeof admin) => ({ authorization: `Bearer ${await keys.sign(u)}` });

const policyEvent = (type: "PolicyActivated" | "PolicyCancelled", policyId: string, clientId: string, version: number) =>
  createEnvelope("quote-policy", {
    eventType: type,
    aggregateType: "Policy",
    aggregateId: policyId,
    aggregateVersion: version,
    actor: { id: "system", role: "system" },
    correlationId: "t",
    payload:
      type === "PolicyActivated"
        ? { policyId, policyNumber: "POL-1", clientId, productId: randomUUID(), productName: "Home", sumInsured: 1_000_000, premium: 1000, currency: "INR", coverages: [], startDate: "2020-01-01", endDate: "2099-01-01" }
        : { policyId, policyNumber: "POL-1", clientId, reason: "test", previousStatus: "active" },
  });

async function activePolicy(clientId = casey.userId) {
  const id = randomUUID();
  await infra.bus.publish(policyEvent("PolicyActivated", id, clientId, 4));
  await infra.bus.drain();
  return id;
}

const claimBody = (policyId: string) => ({ policyId, type: "damage", incidentDate: "2024-05-01", description: "Water damage in the kitchen", amountClaimed: 50_000 });

beforeAll(async () => {
  infra = testInfra();
  keys = await createTestKeys();
  rt = await buildClaimsService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger });
  await rt.ready();
  for (const u of [admin, alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
});
afterAll(async () => rt.close());

describe("claims", () => {
  it("[AC-CLM-02][AC-EVT-01] client files a claim on an active policy", async () => {
    const policyId = await activePolicy();
    const res = await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: claimBody(policyId) });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: "submitted", claimNumber: expect.stringMatching(/^CLM-/) });
    await rt.relay.flush();
    validateEvent(infra.bus.published.find((e) => e.eventType === "ClaimSubmitted" && e.aggregateId === res.json().id)!);
  });

  it("[AC-CLM-02] rejects claims over the sum insured or on cancelled policies; late activation cannot resurrect", async () => {
    const policyId = await activePolicy();
    const over = await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: { ...claimBody(policyId), amountClaimed: 2_000_000 } });
    expect(over.statusCode).toBe(422);
    await infra.bus.publish(policyEvent("PolicyCancelled", policyId, casey.userId, 5));
    await infra.bus.publish(policyEvent("PolicyActivated", policyId, casey.userId, 4)); // stale, out of order
    await infra.bus.drain();
    const res = await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: claimBody(policyId) });
    expect(res.statusCode).toBe(422);
  });

  it("[AC-AUTH-02] agent cannot file or view claims for unassigned clients", async () => {
    const policyId = await activePolicy(cameron.userId);
    expect((await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(alex), payload: claimBody(policyId) })).statusCode).toBe(404);
    const own = await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(cameron), payload: claimBody(policyId) });
    expect((await rt.app.inject({ url: `/v1/claims/${own.json().id}`, headers: await as(alex) })).statusCode).toBe(404);
    expect((await rt.app.inject({ url: `/v1/claims/${own.json().id}`, headers: await as(casey) })).statusCode).toBe(404);
  });

  it("[AC-CLM-01][AC-CLM-03][AC-CLM-04] admin decides; client can edit only while submitted; notes are visible", async () => {
    const policyId = await activePolicy();
    const { id } = (await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: claimBody(policyId) })).json();
    const t = (to: string, extra = {}, who = admin) => as(who).then((h) => rt.app.inject({ method: "POST", url: `/v1/claims/${id}/transitions`, headers: h, payload: { to, ...extra } }));

    expect((await t("under_review", {}, casey)).statusCode).toBe(403);
    expect((await t("paid", { payoutReference: "x123" })).json().code).toBe("INVALID_TRANSITION");
    expect((await rt.app.inject({ method: "PATCH", url: `/v1/claims/${id}`, headers: await as(casey), payload: { amountClaimed: 40_000 } })).statusCode).toBe(200);
    expect((await t("under_review")).statusCode).toBe(200);
    expect((await rt.app.inject({ method: "PATCH", url: `/v1/claims/${id}`, headers: await as(casey), payload: { amountClaimed: 1 } })).json().code).toBe("INVALID_STATE");
    expect((await t("approved", { approvedAmount: 50_000 })).statusCode).toBe(422);
    expect((await t("approved", { approvedAmount: 35_000 })).statusCode).toBe(200);
    expect((await rt.app.inject({ method: "POST", url: `/v1/claims/${id}/notes`, headers: await as(alex), payload: { text: "Payout scheduled" } })).statusCode).toBe(201);
    const paid = await t("paid", { payoutReference: "PAY-778" });
    expect(paid.json()).toMatchObject({ status: "paid", approvedAmount: 35_000 });
    expect((await t("rejected", { reason: "late" })).json().code).toBe("INVALID_TRANSITION");

    const detail = (await rt.app.inject({ url: `/v1/claims/${id}`, headers: await as(casey) })).json();
    expect(detail.history.filter((h: { kind: string }) => h.kind === "note")[0].text).toBe("Payout scheduled");
    await rt.relay.flush();
    const evts = infra.bus.published.filter((e) => e.aggregateId === id).map((e) => e.eventType);
    expect(evts).toEqual(["ClaimSubmitted", "ClaimStatusChanged", "ClaimStatusChanged", "ClaimStatusChanged", "ClaimPaid"]);
  });

  it("[AC-API-01] lists are scoped and paginated", async () => {
    const res = await rt.app.inject({ url: "/v1/claims?limit=1&sort=amountClaimed:desc", headers: await as(casey) });
    expect(res.json().page.limit).toBe(1);
    expect(res.json().items.every((c: { clientId: string }) => c.clientId === casey.userId)).toBe(true);
  });
});
