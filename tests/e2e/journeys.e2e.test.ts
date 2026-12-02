import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_PRODUCTS, SEED_USERS } from "@insurance/platform";
import { startSystem, type System } from "./system.ts";
import { BrowserClient } from "./client.ts";

const PASSWORD = "E2e-Seed-Password-1";
let sys: System;
const client = (u: { email: string }) => {
  const c = new BrowserClient(sys.gatewayUrl);
  return c.login(u.email, PASSWORD).then(() => c);
};

beforeAll(async () => {
  sys = await startSystem({ seedPassword: PASSWORD, publicUrl: "http://app.test", claimsAI: "rules" });
});
afterAll(async () => sys?.close());

const homeQuote = { productId: SEED_PRODUCTS.home, coverageCodes: ["BUILDINGS", "CONTENTS"], sumInsured: 500_000_000, termMonths: 12, age: 41, risk: { construction: "brick", floodZone: "no" } };

describe("core journeys through the gateway", () => {
  it("[AC-AUTH-04][AC-SEC-02] sign-in sets an HttpOnly session; tokens never reach the browser; CSRF enforced", async () => {
    const c = new BrowserClient(sys.gatewayUrl);
    const anon = await c.json("/api/policies/v1/policies");
    expect(anon.status).toBe(401);
    const user = await c.login(SEED_USERS.clientCasey.email, PASSWORD);
    expect(user).toMatchObject({ id: SEED_USERS.clientCasey.id, role: "client" });
    const session = await c.json("/auth/session");
    expect(JSON.stringify(session.body)).not.toMatch(/eyJ/); // no JWTs exposed
    const csrf = c.csrf;
    c.csrf = "";
    expect((await c.json("/api/policies/v1/quotes", { method: "POST", json: homeQuote })).status).toBe(403);
    c.csrf = csrf;
  });

  it("[US-C04..C08][US-D03] client quote → policy → admin approval → payment → active policy, document and claim", async () => {
    const casey = await client(SEED_USERS.clientCasey);
    const admin = await client(SEED_USERS.admin);

    const products = await casey.json("/api/customers/v1/products");
    expect(products.body.items.length).toBe(3);

    // quote & compare
    const q1 = await casey.json("/api/policies/v1/quotes", { method: "POST", json: homeQuote });
    const q2 = await casey.json("/api/policies/v1/quotes", { method: "POST", json: { ...homeQuote, coverageCodes: ["BUILDINGS"] } });
    expect(q1.status).toBe(201);
    expect(q1.body.totalPremium).toBeGreaterThan(q2.body.totalPremium);
    expect(q1.headers.get("x-correlation-id")).toBeTruthy();

    // convert + submit
    const policy = await casey.json(`/api/policies/v1/quotes/${q1.body.id}/convert`, { method: "POST" });
    expect(policy.body.status).toBe("draft");
    expect((await casey.json(`/api/policies/v1/policies/${policy.body.id}/submit`, { method: "POST" })).body.status).toBe("under_review");

    // admin approves
    const approved = await admin.json(`/api/policies/v1/policies/${policy.body.id}/approve`, { method: "POST" });
    expect(approved.body.status).toBe("approved");
    await sys.settle();

    // invoice issued → client pays (idempotent)
    const invoices = await casey.json(`/api/payments/v1/invoices?policyId=${policy.body.id}`);
    expect(invoices.body.items).toHaveLength(1);
    const invoice = invoices.body.items[0];
    expect(invoice.amount).toBe(q1.body.totalPremium);
    const payBody = { invoiceId: invoice.id, paymentMethodToken: "tok_visa_4242" };
    const key = { "idempotency-key": `pay-${invoice.id}` };
    const pay1 = await casey.json("/api/payments/v1/payments", { method: "POST", json: payBody, headers: key });
    const pay2 = await casey.json("/api/payments/v1/payments", { method: "POST", json: payBody, headers: key });
    expect(pay1.status).toBe(201);
    expect(pay2.body.id).toBe(pay1.body.id);
    expect(sys.payments.charges.filter((ch) => ch.idempotencyKey === key["idempotency-key"])).toHaveLength(1);
    await sys.settle();

    // policy active, document available, notifications received
    const active = await casey.json(`/api/policies/v1/policies/${policy.body.id}`);
    expect(active.body).toMatchObject({ status: "active", startDate: expect.any(String), endDate: expect.any(String) });
    const docs = await casey.json(`/api/notifications/v1/documents?policyId=${policy.body.id}`);
    expect(docs.body.items).toHaveLength(1);
    const content = await casey.raw(`/api/notifications/v1/documents/${docs.body.items[0].id}/content`);
    expect(await content.text()).toContain(active.body.policyNumber);
    const notes = await casey.json("/api/notifications/v1/notifications");
    expect(notes.body.items.map((n: { title: string }) => n.title).join(" ")).toContain(`Policy ${active.body.policyNumber} is active`);

    // claim lifecycle
    const claim = await casey.json("/api/claims/v1/claims", {
      method: "POST",
      json: { policyId: policy.body.id, type: "damage", incidentDate: active.body.startDate, description: "Burst pipe flooded the kitchen", amountClaimed: 150_000 },
    });
    expect(claim.status).toBe(201);
    // AI claims agent: client asks for status; admin gets an advisory triage (offline engine in tests)
    const chat = await casey.json("/api/claims/v1/claims/assistant", { method: "POST", json: { messages: [{ role: "user", content: "What's the status of my claim?" }] } });
    expect(chat.status).toBe(200);
    expect(chat.body.reply).toContain(claim.body.claimNumber);
    // [AC-AI-05] coverage questions are answered from seeded Home Standard wording (customer-product → ProductUpdated → claims)
    const wording = await casey.json("/api/claims/v1/claims/assistant", { method: "POST", json: { messages: [{ role: "user", content: "Is flood damage covered?" }] } });
    expect(wording.status).toBe(200);
    const cited = wording.body.citations.map((c: { clauseId: string; includedInPolicy: boolean | null }) => c.clauseId);
    expect(cited).toEqual(expect.arrayContaining(["HOME_STD-C3"]));
    expect(wording.body.citations.find((c: { clauseId: string }) => c.clauseId === "HOME_STD-C3").includedInPolicy).toBe(false);
    const aiReview = await admin.json(`/api/claims/v1/claims/${claim.body.id}/ai-review`, { method: "POST" });
    expect(aiReview.status).toBe(201);
    expect(["approve", "reject", "request_info"]).toContain(aiReview.body.recommendation);
    // [AC-AI-06] the triage is checked against the policy wording: a burst pipe is Buildings cover (held); flooding needs Flood (not held)
    const reviewed = aiReview.body.citations.map((c: { clauseId: string }) => c.clauseId);
    expect(reviewed).toEqual(expect.arrayContaining(["HOME_STD-C1", "HOME_STD-C3"]));
    expect(aiReview.body.riskFlags.map((f: { flag: string }) => f.flag).join(" ")).toContain("§C3 Flood");
    expect((await casey.json(`/api/claims/v1/claims/${claim.body.id}/ai-review`)).status).toBe(403);

    for (const step of [{ to: "under_review" }, { to: "approved", approvedAmount: 120_000 }, { to: "paid", payoutReference: "PAYOUT-1" }]) {
      expect((await admin.json(`/api/claims/v1/claims/${claim.body.id}/transitions`, { method: "POST", json: step })).status).toBe(200);
    }
    const bad = await admin.json(`/api/claims/v1/claims/${claim.body.id}/transitions`, { method: "POST", json: { to: "under_review" } });
    expect(bad.body.code).toBe("INVALID_TRANSITION");
    await sys.settle();
    expect(sys.email.sent.some((m) => m.subject.includes(claim.body.claimNumber) && m.subject.includes("paid"))).toBe(true);

    // admin audit trail spans services
    const audit = await admin.json("/api/admin/audit-logs?limit=100");
    const actions = audit.body.items.map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["policy.approve", "claim.paid"]));
  });

  it("[US-A03][AC-AUTH-02] agent works for assigned clients only", async () => {
    const alex = await client(SEED_USERS.agentAlex);
    const customers = await alex.json("/api/customers/v1/customers");
    expect(customers.body.items.map((c: { id: string }) => c.id).sort()).toEqual([SEED_USERS.clientCasey.id, SEED_USERS.clientChris.id].sort());
    const forChris = await alex.json("/api/policies/v1/quotes", { method: "POST", json: { ...homeQuote, clientId: SEED_USERS.clientChris.id } });
    expect(forChris.status).toBe(201);
    const forCameron = await alex.json("/api/policies/v1/quotes", { method: "POST", json: { ...homeQuote, clientId: SEED_USERS.clientCameron.id } });
    expect(forCameron.status).toBe(404);
    expect((await alex.json(`/api/customers/v1/customers/${SEED_USERS.clientCameron.id}`)).status).toBe(404);
  });

  it("[NFR-07][AC-AUTH-01] cross-role and cross-account access is denied", async () => {
    const chris = await client(SEED_USERS.clientChris);
    const cameron = await client(SEED_USERS.clientCameron);
    const quote = await chris.json("/api/policies/v1/quotes", { method: "POST", json: homeQuote });
    expect((await cameron.json(`/api/policies/v1/quotes/${quote.body.id}`)).status).toBe(404);
    expect((await chris.json("/api/identity/v1/users")).status).toBe(403);
    expect((await chris.json("/api/admin/audit-logs")).status).toBe(403);
    expect((await chris.json("/api/customers/v1/products", { method: "POST", json: {} })).status).toBe(400);
    expect((await chris.raw("/api/identity/metrics")).status).toBe(404); // internals are not routable
  });

  it("[US-D01][AC-AUTH-03] admin suspension takes effect across services", async () => {
    const admin = await client(SEED_USERS.admin);
    const reg = await new BrowserClient(sys.gatewayUrl).json("/api/identity/v1/registrations", {
      method: "POST",
      json: { email: "new.client@example.com", password: "Brand-New-Pass-9", displayName: "New Client" },
    });
    expect(reg.status).toBe(201);
    await sys.settle();
    const newbie = new BrowserClient(sys.gatewayUrl);
    await newbie.login("new.client@example.com", "Brand-New-Pass-9");
    expect((await newbie.json("/api/policies/v1/quotes")).status).toBe(200);
    const suspend = await admin.json(`/api/identity/v1/users/${reg.body.id}/status`, { method: "PATCH", json: { status: "suspended", reason: "fraud check" } });
    expect(suspend.status).toBe(200);
    await sys.settle();
    const denied = await newbie.json("/api/policies/v1/quotes");
    expect(denied.body.code).toBe("ACCOUNT_INACTIVE");
  });
});
