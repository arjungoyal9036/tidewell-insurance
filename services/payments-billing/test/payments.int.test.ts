import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, validateEvent, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildPaymentsService } from "../src/app.ts";
import { MockPaymentProvider } from "../src/provider.ts";

let rt: ServiceRuntime;
let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
const provider = new MockPaymentProvider();
const admin = testUser("admin", { userId: SEED_USERS.admin.id });
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });
const as = async (u: typeof admin, key?: string) => ({ authorization: `Bearer ${await keys.sign(u)}`, ...(key ? { "idempotency-key": key } : {}) });

const policyEvent = (eventType: string, policyId: string, clientId: string, payload: object) =>
  createEnvelope("quote-policy", { eventType, aggregateType: "Policy", aggregateId: policyId, aggregateVersion: 3, actor: { id: "system", role: "system" }, correlationId: "t", payload: { policyId, clientId, ...payload } });

async function invoiceFor(clientId = casey.userId) {
  const policyId = randomUUID();
  const approved = policyEvent("PolicyApproved", policyId, clientId, { policyNumber: "POL-1", premium: 27_000, currency: "INR", termMonths: 12, sumInsured: 10_000_000 });
  await infra.bus.publish(approved);
  infra.bus.redeliver(approved);
  await infra.bus.drain();
  const { rows } = await infra.db.query("SELECT id FROM invoices WHERE policy_id = $1", [policyId]);
  expect(rows).toHaveLength(1); // AC-EVT-02: redelivery creates no second invoice
  return { policyId, invoiceId: rows[0]!.id as string };
}

const pay = async (invoiceId: string, key: string, token = "tok_visa_4242", who = casey) =>
  rt.app.inject({ method: "POST", url: "/v1/payments", headers: await as(who, key), payload: { invoiceId, paymentMethodToken: token } });

beforeAll(async () => {
  infra = testInfra();
  keys = await createTestKeys();
  rt = await buildPaymentsService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, provider });
  await rt.ready();
  for (const u of [admin, alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
});
afterAll(async () => rt.close());

describe("payments", () => {
  it("[AC-PAY-01] duplicate Idempotency-Key replays the response and charges once", async () => {
    const { invoiceId } = await invoiceFor();
    const key = "pay-" + randomUUID();
    const a = await pay(invoiceId, key);
    const b = await pay(invoiceId, key);
    expect(a.statusCode).toBe(201);
    expect(b.json()).toEqual(a.json());
    expect(b.headers["idempotent-replayed"]).toBe("true");
    expect(provider.charges.filter((c) => c.idempotencyKey === key)).toHaveLength(1);
    expect((await pay(invoiceId, key, "tok_other_9999")).json().code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await pay(invoiceId, "pay-" + randomUUID())).json().code).toBe("INVOICE_NOT_OPEN");
    await rt.relay.flush();
    validateEvent(infra.bus.published.find((e) => e.eventType === "PaymentSucceeded" && e.payload.invoiceId === invoiceId)!);
    expect(JSON.stringify(a.json())).not.toContain("tok_visa_4242");
  });

  it("[AC-PAY-02] declined card → PaymentFailed and the invoice stays open", async () => {
    const { invoiceId } = await invoiceFor();
    const res = await pay(invoiceId, "pay-" + randomUUID(), "tok_fail_0001");
    expect(res.json()).toMatchObject({ status: "failed", failureCode: "card_declined" });
    expect((await rt.app.inject({ url: `/v1/invoices/${invoiceId}`, headers: await as(casey) })).json().status).toBe("open");
    await rt.relay.flush();
    expect(infra.bus.published.some((e) => e.eventType === "PaymentFailed" && e.payload.invoiceId === invoiceId)).toBe(true);
  });

  it("[AC-AUTH-02][AC-AUTH-01] cross-account invoices are invisible; admins cannot pay", async () => {
    const { invoiceId } = await invoiceFor(cameron.userId);
    expect((await rt.app.inject({ url: `/v1/invoices/${invoiceId}`, headers: await as(alex) })).statusCode).toBe(404);
    expect((await pay(invoiceId, "pay-" + randomUUID(), "tok_visa_4242", casey)).statusCode).toBe(404);
    expect((await pay(invoiceId, "pay-" + randomUUID(), "tok_visa_4242", admin)).statusCode).toBe(403);
    const list = await rt.app.inject({ url: "/v1/invoices", headers: await as(casey) });
    expect(list.json().items.every((i: { clientId: string }) => i.clientId === casey.userId)).toBe(true);
  });

  it("[AC-PAY-03] refunds are bounded by the captured amount", async () => {
    const { invoiceId } = await invoiceFor();
    const p = (await pay(invoiceId, "pay-" + randomUUID())).json();
    const refund = (amount: number, key: string) =>
      as(admin, key).then((h) => rt.app.inject({ method: "POST", url: "/v1/refunds", headers: h, payload: { paymentId: p.id, amount, reason: "goodwill" } }));
    expect((await refund(10_000, "ref-" + randomUUID())).statusCode).toBe(201);
    expect((await refund(20_000, "ref-" + randomUUID())).statusCode).toBe(422);
    expect((await refund(17_000, "ref-" + randomUUID())).statusCode).toBe(201);
    expect((await rt.app.inject({ url: `/v1/payments/${p.id}`, headers: await as(casey) })).json().status).toBe("refunded");
  });

  it("[AC-POL-03] PolicyActivationFailed refunds the payment automatically", async () => {
    const { invoiceId, policyId } = await invoiceFor();
    const p = (await pay(invoiceId, "pay-" + randomUUID())).json();
    await infra.bus.publish(policyEvent("PolicyActivationFailed", policyId, casey.userId, { paymentId: p.id, invoiceId, reason: "policy is cancelled" }));
    await infra.bus.drain();
    expect((await rt.app.inject({ url: `/v1/payments/${p.id}`, headers: await as(casey) })).json().status).toBe("refunded");
  });

  it("PolicyCancelled voids the open invoice", async () => {
    const { invoiceId, policyId } = await invoiceFor();
    await infra.bus.publish(policyEvent("PolicyCancelled", policyId, casey.userId, { policyNumber: "POL-1", reason: "x", previousStatus: "approved" }));
    await infra.bus.drain();
    expect((await rt.app.inject({ url: `/v1/invoices/${invoiceId}`, headers: await as(casey) })).json().status).toBe("void");
  });
});
