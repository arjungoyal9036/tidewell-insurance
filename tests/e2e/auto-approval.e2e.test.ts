import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_PRODUCTS, SEED_USERS } from "@insurance/platform";
import type { JsonModelClient, JsonRequest } from "@insurance/platform/ai";
import { RulesClaimsAI, type ClaimsAI } from "../../services/claims/src/assistant.ts";
import { AIDocumentAnalyzer } from "../../services/notification-document/src/document-ai.ts";
import { makePdf } from "../../services/notification-document/test/pdf-fixture.ts";
import { startSystem, type System } from "./system.ts";
import { BrowserClient } from "./client.ts";

const PASSWORD = "E2e-Seed-Password-1";

/** Stand-in vision model: reads the patient name out of the PDF text it is given, so the identity check is real. */
const visionModel: JsonModelClient & { calls: JsonRequest[] } = {
  provider: "azure-openai",
  model: "fake-vision",
  acceptsPdf: false,
  calls: [],
  async ask(req) {
    this.calls.push(req);
    const text = JSON.stringify(req.turns);
    const name = /Patient: ([A-Za-z ]+?)\\n|Patient: ([A-Za-z ]+)/.exec(text);
    return {
      documentType: "hospital_bill",
      summary: "Hospital bill for treatment of a heart attack.",
      keyFacts: ["Admitted for a heart attack"],
      concerns: [],
      personName: (name?.[1] ?? name?.[2] ?? "").trim() || null,
      personDateOfBirth: "1990-04-12",
      documentDate: null,
      incidentDate: null,
      issuer: "City Hospital",
      referenceNumber: "B-77",
      totalAmountRupees: 8000,
    };
  },
};
/** Stand-in claims model that approves; the deterministic rules must agree for an automatic approval. */
const approvingModel: ClaimsAI = {
  mode: "azure-openai",
  chat: (i) => new RulesClaimsAI().chat(i),
  async review(input) {
    return { source: "azure-openai", model: "fake", review: { summary: "s", missingInformation: [], riskFlags: [], recommendation: "approve", suggestedApprovedAmount: input.claim.amountClaimed, rationale: "r", citations: [] } };
  },
};

let sys: System;
const login = async (u: { email: string }) => {
  const c = new BrowserClient(sys.gatewayUrl);
  await c.login(u.email, PASSWORD);
  return c;
};

/** Uploads like the claim form: the consent field first, then the file. */
async function uploadEvidence(c: BrowserClient, pdf: Buffer, consent: boolean) {
  const form = new FormData();
  if (consent) form.append("aiConsent", "true");
  form.append("file", new Blob([pdf], { type: "application/pdf" }), "bill.pdf");
  const res = await c.raw("/api/notifications/v1/documents", { method: "POST", body: form });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; aiConsent: boolean };
}

beforeAll(async () => {
  sys = await startSystem({ seedPassword: PASSWORD, publicUrl: "http://app.test", claimsAI: approvingModel, documentAnalyzer: new AIDocumentAnalyzer(visionModel), autoApproveMaxPaise: 25_000_00 });
});
afterAll(async () => sys?.close());

describe("[AC-AI-08][AC-AI-09][AC-CLM-05] evidence read by AI, small clean claim approved automatically", () => {
  it("profile → active policy → consented bill → small claim auto-approved → admin pays; a large or unconsented claim waits for an admin", async () => {
    const casey = await login(SEED_USERS.clientCasey);
    const admin = await login(SEED_USERS.admin);

    // Profile (date of birth + city reach claims via CustomerUpdated)
    const profile = await casey.json(`/api/customers/v1/customers/${SEED_USERS.clientCasey.id}`, {
      method: "PUT",
      json: { fullName: "Casey Client", dateOfBirth: "1990-04-12", phone: "+91 98000 00001", address: { line1: "1 MG Road", city: "Pune", postalCode: "411001", country: "IN" } },
    });
    expect(profile.status).toBe(200);

    // Active term-life policy with critical-illness cover
    const quote = await casey.json("/api/policies/v1/quotes", { method: "POST", json: { productId: SEED_PRODUCTS.life, coverageCodes: ["DEATH", "CRITICAL"], sumInsured: 250_000_000, termMonths: 120, age: 36, risk: { smoker: "no" } } });
    expect(quote.status).toBe(201);
    const policy = await casey.json(`/api/policies/v1/quotes/${quote.body.id}/convert`, { method: "POST" });
    await casey.json(`/api/policies/v1/policies/${policy.body.id}/submit`, { method: "POST" });
    await admin.json(`/api/policies/v1/policies/${policy.body.id}/approve`, { method: "POST" });
    await sys.settle();
    const invoice = (await casey.json(`/api/payments/v1/invoices?policyId=${policy.body.id}`)).body.items[0];
    await casey.json("/api/payments/v1/payments", { method: "POST", json: { invoiceId: invoice.id, paymentMethodToken: "tok_visa_4242" }, headers: { "idempotency-key": `pay-${invoice.id}` } });
    await sys.settle();
    const active = (await casey.json(`/api/policies/v1/policies/${policy.body.id}`)).body;
    expect(active.status).toBe("active");
    // The policy has been in force for two months (an incident days after the start is rightly flagged for a person).
    const started = "2026-01-01";
    const incident = "2026-03-02";
    await sys.services[3]!.db.query("UPDATE policies SET start_date = $2 WHERE id = $1", [policy.body.id, started]);

    // Consented bill → read by the (fake) vision model → DocumentAnalyzed → claims
    const bill = await uploadEvidence(casey, makePdf(["CITY HOSPITAL - FINAL BILL", "Patient: Casey Client", "Total: Rs 8,000"]), true);
    expect(bill.aiConsent).toBe(true);
    await sys.settle();
    expect((await casey.json(`/api/notifications/v1/documents/${bill.id}`)).body.analysisStatus).toBe("analysed");
    expect(JSON.stringify(visionModel.calls[0]!.turns)).toContain("Patient: Casey Client");

    // Small medical claim with the bill: approved by the system, not paid
    const small = await casey.json("/api/claims/v1/claims", {
      method: "POST",
      json: { policyId: policy.body.id, type: "medical", incidentDate: incident, description: "Diagnosed with a heart attack and admitted to City Hospital for treatment and recovery.", amountClaimed: 8_000_00, documentIds: [bill.id] },
    });
    expect(small.status).toBe(201);
    await sys.settle();
    const approved = (await casey.json(`/api/claims/v1/claims/${small.body.id}`)).body;
    const review = (await admin.json(`/api/claims/v1/claims/${small.body.id}/ai-review`)).body;
    expect(approved, JSON.stringify(review.autoApproval)).toMatchObject({ status: "approved", approvedAmount: 8_000_00 });
    expect(approved.history.at(-1)).toMatchObject({ to: "approved", actorRole: "system", actorId: "auto-approval" });
    expect(review).toMatchObject({ trigger: "auto", autoApproval: { approved: true }, evidence: { claimant: { name: "Casey Client", city: "Pune", age: expect.any(Number) } } });
    expect(review.evidence.documents[0]).toMatchObject({ documentType: "hospital_bill", checks: { nameMatchesClaimant: true, dobMatchesClaimant: true } });

    // The admin still pays it; the client is notified of approval and payment.
    const paid = await admin.json(`/api/claims/v1/claims/${small.body.id}/transitions`, { method: "POST", json: { to: "paid", payoutReference: "PAYOUT-AUTO-1" } });
    expect(paid.body.status).toBe("paid");
    await sys.settle();
    expect(sys.email.sent.some((m) => m.subject.includes(small.body.claimNumber) && m.subject.includes("paid"))).toBe(true);

    // Without consent the bill is never sent to a model, and the claim waits for an admin.
    const callsBefore = visionModel.calls.length;
    const unconsented = await uploadEvidence(casey, makePdf(["CITY HOSPITAL - FINAL BILL", "Patient: Casey Client"]), false);
    const second = await casey.json("/api/claims/v1/claims", {
      method: "POST",
      json: { policyId: policy.body.id, type: "medical", incidentDate: incident, description: "Cardiac rehabilitation sessions after the same heart attack, billed separately.", amountClaimed: 5_000_00, documentIds: [unconsented.id] },
    });
    await sys.settle();
    expect(visionModel.calls.length).toBe(callsBefore);
    expect((await casey.json(`/api/claims/v1/claims/${second.body.id}`)).body.status).toBe("submitted");
    const why = (await admin.json(`/api/claims/v1/claims/${second.body.id}/ai-review`)).body.autoApproval.reasons.join("\n");
    expect(why).toMatch(/no consent/);
    expect(why).toMatch(/same incident date/);

    // Above the limit: never triaged automatically.
    const large = await casey.json("/api/claims/v1/claims", {
      method: "POST",
      json: { policyId: policy.body.id, type: "medical", incidentDate: incident, description: "Bypass surgery after the heart attack, at City Hospital.", amountClaimed: 90_000_00, documentIds: [bill.id] },
    });
    await sys.settle();
    expect((await casey.json(`/api/claims/v1/claims/${large.body.id}`)).body.status).toBe("submitted");
    expect((await admin.json(`/api/claims/v1/claims/${large.body.id}/ai-review`)).status).toBe(404);

    const actions = (await admin.json("/api/admin/audit-logs?limit=100")).body.items.map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["claim.auto_approved", "claim.paid"]));
  });
});
