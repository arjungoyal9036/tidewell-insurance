import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, loadEventCatalog, validateEvent, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildClaimsService } from "../src/app.ts";
import { AzureOpenAIClaimsAI, RulesClaimsAI, type ClaimReview, type ClaimsAI, type ReviewInput } from "../src/assistant.ts";
import { autoApprovalBlockers, autoApproveMaxFromEnv } from "../src/auto-triage.ts";
import { ageOn, documentContext, namesMatch, redactDateOfBirth } from "../src/review-input.ts";
import { sanitizeReview } from "../src/review.ts";

const admin = testUser("admin", { userId: SEED_USERS.admin.id });
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });

const LIMIT = 25_000_00; // ₹25,000

/** A model stand-in whose recommendation each test sets; it records the review input and can act mid-review. */
const model = {
  recommendation: "approve" as ClaimReview["recommendation"],
  flags: [] as ClaimReview["riskFlags"],
  inputs: [] as ReviewInput[],
  during: null as null | (() => Promise<void>),
};
const scriptedAI: ClaimsAI = {
  mode: "azure-openai",
  chat: (input) => new RulesClaimsAI().chat(input),
  async review(input) {
    model.inputs.push(input);
    if (model.during) await model.during();
    return {
      source: "azure-openai",
      model: "fake",
      review: { summary: "s", missingInformation: [], riskFlags: model.flags, recommendation: model.recommendation, suggestedApprovedAmount: input.claim.amountClaimed, rationale: "r", citations: [] },
    };
  },
};

let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
let rt: ServiceRuntime;
const as = async (u: typeof admin) => ({ authorization: `Bearer ${await keys.sign(u)}` });

const publish = async (producer: Parameters<typeof createEnvelope>[0], eventType: string, aggregateType: string, aggregateId: string, version: number, payload: object) => {
  await rt.bus.publish(createEnvelope(producer, { eventType, aggregateType, aggregateId, aggregateVersion: version, actor: { id: "system", role: "system" }, correlationId: "t", payload }));
  await infra.bus.drain();
};

const customer = (who: typeof casey, version: number, over: object = {}) =>
  publish("customer-product", "CustomerUpdated", "Customer", who.userId, version, {
    customerId: who.userId,
    fullName: "Casey Client",
    email: "casey@example.test",
    phone: "+919800000001",
    profileComplete: true,
    dateOfBirth: "1990-04-12",
    city: "Pune",
    ...over,
  });

async function policy(clientId: string, startDate = "2025-01-01") {
  const policyId = randomUUID();
  await publish("quote-policy", "PolicyActivated", "Policy", policyId, 4, {
    policyId, policyNumber: `POL-2026-${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`, clientId, productId: randomUUID(), productName: "Health Plus",
    sumInsured: 5_00_000_00, premium: 1000, currency: "INR", coverages: [{ code: "HOSPITAL", name: "Hospital" }], startDate, endDate: "2099-01-01",
  });
  return policyId;
}

const medical = {
  documentType: "medical_report", summary: "Discharge summary for a fractured wrist.", keyFacts: ["Fracture of the left wrist"], concerns: [],
  personName: "CASEY CLIENT", personDateOfBirth: "1990-04-12", documentDate: "2026-11-22", incidentDate: "2026-11-20",
  issuer: "City Hospital", referenceNumber: "DS-1", totalAmount: 8_000_00, currency: "INR",
};

async function analysed(documentId: string, clientId: string, analysis: object | null = medical, status = "analysed", reason: string | null = null, at = new Date().toISOString()) {
  await publish("notification-document", "DocumentAnalyzed", "Document", documentId, 1, { documentId, clientId, status, reason, analysis, source: analysis ? "azure-openai" : null, model: analysis ? "fake" : null, analysedAt: at });
}

async function fileClaim(who: typeof casey, body: Record<string, unknown>) {
  const policyId = (body.policyId as string | undefined) ?? (await policy(who.userId));
  const res = await rt.app.inject({
    method: "POST", url: "/v1/claims", headers: await as(who),
    payload: { policyId, type: "medical", incidentDate: "2026-11-20", description: "Slipped on the stairs and fractured my left wrist; admitted to City Hospital.", amountClaimed: 8_000_00, documentIds: [], ...body },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; policyId: string };
}

const claim = async (id: string) => (await rt.app.inject({ url: `/v1/claims/${id}`, headers: await as(admin) })).json();
const triage = async (id: string) => (await rt.db.query("SELECT * FROM claim_auto_triage WHERE claim_id = $1", [id])).rows[0];
const latestReview = async (id: string) => (await rt.app.inject({ url: `/v1/claims/${id}/ai-review`, headers: await as(admin) })).json();

beforeAll(async () => {
  keys = await createTestKeys();
  infra = testInfra();
  rt = await buildClaimsService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, ai: scriptedAI, autoApproveMaxPaise: LIMIT });
  await rt.ready();
  for (const u of [admin, alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
  await customer(casey, 2);
});
afterAll(async () => rt.close());
beforeEach(() => {
  model.recommendation = "approve";
  model.flags = [];
  model.inputs = [];
  model.during = null;
});

describe("[AC-AI-09] what the review knows about the claimant and their documents", () => {
  it("contract: consumes exactly the events the catalog lists for claims", () => {
    const expected = Object.entries(loadEventCatalog()).filter(([, v]) => v.consumers.includes("claims")).map(([k]) => k).sort();
    expect(rt.consumedEventTypes()).toEqual(expected);
  });

  it("keeps a version-guarded profile and the newest document finding", async () => {
    await customer(casey, 1, { fullName: "Stale Name" });
    expect((await rt.db.query("SELECT full_name, city FROM client_profiles WHERE client_id = $1", [casey.userId])).rows[0]).toEqual({ full_name: "Casey Client", city: "Pune" });
    const doc = randomUUID();
    await analysed(doc, casey.userId, medical, "analysed", null, "2026-12-01T10:00:00.000Z");
    await analysed(doc, casey.userId, null, "not_analysed", "failed", "2026-12-01T09:00:00.000Z"); // older, arrives late
    expect((await rt.db.query("SELECT status FROM document_findings WHERE document_id = $1", [doc])).rows[0]!.status).toBe("analysed");
  });

  it("sends the model name, age and city only, plus app-computed document checks and full claim history", async () => {
    const doc = randomUUID();
    await analysed(doc, casey.userId);
    const earlier = await fileClaim(casey, { type: "damage", description: "Earlier: water from a burst pipe damaged the kitchen floor.", amountClaimed: 50_000_00, incidentDate: "2026-11-20" });
    const { id } = await fileClaim(casey, { documentIds: [doc], amountClaimed: 40_000_00 }); // above the limit: no auto-triage
    expect(await triage(id)).toBeUndefined();

    const requests: string[] = [];
    const azure = new AzureOpenAIClaimsAI({ endpoint: "https://x.openai.azure.com", apiKey: "k", deployment: "d" }, async (_u, init) => {
      requests.push(JSON.parse(init.body as string).messages[1].content);
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ summary: "s", missingInformation: [], riskFlags: [], recommendation: "request_info", suggestedApprovedAmount: null, rationale: "r", citations: [] }) } }] }));
    });
    const viaAzure = await buildClaimsService({ db: rt.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, ai: azure });
    expect((await viaAzure.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(admin) })).statusCode).toBe(201);
    const sent = requests[0]!;
    const file = JSON.parse(/<claim_file>\n([\s\S]*)\n<\/claim_file>/.exec(sent)![1]!);

    expect(file.claimant).toEqual({ name: "Casey Client", age: ageOn("1990-04-12", new Date().toISOString().slice(0, 10)), city: "Pune", profileComplete: true });
    for (const secret of ["1990-04-12", "+919800000001", "casey@example.test", "CASEY CLIENT", "personName", "personDateOfBirth"]) expect(sent).not.toContain(secret);
    expect(file.documents[0]).toMatchObject({
      status: "analysed", documentType: "medical_report", totalAmount: "₹8,000", totalAmountPaise: 8_000_00,
      checks: { consented: true, analysed: true, nameMatchesClaimant: true, dobMatchesClaimant: true, incidentDateMatchesClaim: true, datedWithinPolicyPeriod: true },
    });
    expect(file.claimHistory).toEqual(expect.arrayContaining([expect.objectContaining({ type: "damage", amountClaimed: "₹50,000", sameIncidentDate: true })]));
    expect(file.statusHistory[0]).toMatchObject({ kind: "status", to: "submitted" });
    expect(JSON.stringify(file.statusHistory)).not.toContain(casey.userId);
    expect(file.policy).toMatchObject({ productName: "Health Plus", coverages: ["HOSPITAL"] });

    const stored = await latestReview(id);
    expect(stored.evidence).toMatchObject({ claimant: { name: "Casey Client", city: "Pune" }, otherClaims: expect.any(Number), sameIncidentDate: true });
    expect(stored.evidence.documents[0].checks.nameMatchesClaimant).toBe(true);
    expect(earlier.id).toBeTruthy();
  });

  it("flags mismatched documents, foreign documents, missing evidence and claim history (offline rules)", async () => {
    const wrongPerson = randomUUID();
    const foreign = randomUUID();
    const unconsented = randomUUID();
    await analysed(wrongPerson, casey.userId, { ...medical, personName: "Ravi Kumar", personDateOfBirth: "1985-01-01", incidentDate: "2026-10-01", documentType: "pharmacy_receipt", totalAmount: 1_000_00, concerns: ["Stamp looks pasted on"] });
    await analysed(foreign, cameron.userId);
    await analysed(unconsented, casey.userId, null, "not_analysed", "no_consent");
    const { id } = await fileClaim(casey, { documentIds: [wrongPerson, foreign, unconsented], amountClaimed: 30_000_00 });
    const res = await new RulesClaimsAI().review(model.inputs[0] ?? (await reviewInputOf(id)));
    const flags = res.review.riskFlags.map((f) => `${f.severity}: ${f.flag}`).join("\n");
    expect(flags).toMatch(/high: Document 1 .*name on it does not match/);
    expect(flags).toMatch(/high: Document 1 .*date of birth on it does not match/);
    expect(flags).toMatch(/medium: Document 1 .*different incident date/);
    expect(flags).toMatch(/medium: Document 1 .*Stamp looks pasted on/);
    expect(flags).toMatch(/high: Document 2 .*not uploaded for this claimant/);
    expect(flags).toMatch(/medium: Bills and estimates total ₹1,000, under 80% of the ₹30,000 claimed/);
    expect(flags).toMatch(/high: Another claim by this client has the same incident date/);
    expect(res.review.missingInformation.join("\n")).toMatch(/Document 3 .*no consent[\s\S]*A medical report or hospital bill/);
    expect(res.review.recommendation).toBe("request_info");
  });

  it("matches names regardless of case, titles and word order", () => {
    expect(namesMatch("Dr. CASEY  Client", "casey client")).toBe(true);
    expect(namesMatch("Client, Casey", "Casey Client")).toBe(true);
    expect(namesMatch("Casey", "Casey Client")).toBe(true);
    expect(namesMatch("Cassie Client", "Casey Client")).toBe(false);
    expect(ageOn("1990-04-12", "2026-04-11")).toBe(35);
    expect(ageOn("1990-04-12", "2026-04-12")).toBe(36);
  });
});

/** The review input as the scripted model last received it, produced by running an admin review. */
async function reviewInputOf(id: string): Promise<ReviewInput> {
  model.inputs = [];
  await rt.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(admin) });
  return model.inputs[0]!;
}

describe("[AC-CLM-05] automatic approval of small, clean claims", () => {
  /** A fresh client with a profile, so other tests' claims don't show up in its history. */
  async function newClient() {
    const who = testUser("client", { assignedAgentId: alex.userId });
    await infra.bus.publish(identityChanged(who));
    await infra.bus.drain();
    await customer(who, 1);
    return who;
  }

  it("waits for the documents, then approves as the system with history, events and audit; payment stays manual", async () => {
    const who = await newClient();
    const doc = randomUUID();
    const { id } = await fileClaim(who, { documentIds: [doc] });
    expect(await triage(id)).toMatchObject({ done: false });

    await rt.runWorkers(); // document not analysed yet: keeps waiting, no model call
    expect(model.inputs).toHaveLength(0);
    expect((await triage(id))!.done).toBe(false);

    await analysed(doc, who.userId); // wakes the triage
    await rt.runWorkers();
    const c = await claim(id);
    expect(c).toMatchObject({ status: "approved", approvedAmount: 8_000_00 });
    expect(c.history.slice(-2)).toEqual([
      expect.objectContaining({ kind: "status", from: "submitted", to: "under_review", actorId: "auto-approval", actorRole: "system" }),
      expect.objectContaining({ kind: "status", from: "under_review", to: "approved", actorId: "auto-approval", actorRole: "system", text: expect.stringMatching(/^Auto-approved: ₹8,000/) }),
    ]);

    await rt.relay.flush();
    const events = infra.bus.published.filter((e) => e.eventType === "ClaimStatusChanged" && e.aggregateId === id);
    expect(events.map((e) => e.payload.to)).toEqual(["under_review", "approved"]);
    for (const e of events) {
      expect(() => validateEvent(e)).not.toThrow();
      expect(e.actor).toEqual({ id: "auto-approval", role: "system" });
    }
    const audit = await rt.db.query("SELECT actor_id, actor_role, details FROM audit_log WHERE action = 'claim.auto_approved' AND resource_id = $1", [id]);
    expect(audit.rows[0]).toMatchObject({ actor_id: "auto-approval", actor_role: "system", details: { approvedAmount: 8_000_00, source: "azure-openai" } });
    expect(await latestReview(id)).toMatchObject({ trigger: "auto", requestedBy: null, autoApproval: { approved: true, reasons: [] } });
    expect(await triage(id)).toMatchObject({ done: true, outcome: { approved: true } });

    // Never paid automatically: an admin still has to mark it paid.
    await rt.runWorkers();
    expect((await claim(id)).status).toBe("approved");
  });

  it("leaves the claim to an admin, with the reasons, when the AI or the rules find anything", async () => {
    const who = await newClient();
    const doc = randomUUID();
    await analysed(doc, who.userId);
    model.recommendation = "request_info";
    const { id } = await fileClaim(who, { documentIds: [doc] });
    await rt.runWorkers();
    expect((await claim(id)).status).toBe("submitted");
    const review = await latestReview(id);
    expect(review).toMatchObject({ trigger: "auto", autoApproval: { approved: false } });
    expect(review.autoApproval.reasons).toContain("The AI review recommends request info");
    expect(await triage(id)).toMatchObject({ done: true, outcome: { approved: false } });

    const who2 = await newClient();
    const mismatched = randomUUID();
    await analysed(mismatched, who2.userId, { ...medical, personName: "Ravi Kumar" });
    const second = await fileClaim(who2, { documentIds: [mismatched] });
    await rt.runWorkers();
    expect((await claim(second.id)).status).toBe("submitted");
    expect((await latestReview(second.id)).autoApproval.reasons.join("\n")).toMatch(/name on it does not match[\s\S]*Document 1 failed: nameMatchesClaimant[\s\S]*No document names the claimant/);
  });

  it("never approves without consent, without documents, or above the limit", async () => {
    const who = await newClient();
    const doc = randomUUID();
    await analysed(doc, who.userId, null, "not_analysed", "no_consent");
    const noConsent = await fileClaim(who, { documentIds: [doc] });
    const noDocs = await fileClaim(who, { documentIds: [], incidentDate: "2026-11-01" });
    const overLimit = await fileClaim(who, { documentIds: [], amountClaimed: LIMIT + 1, incidentDate: "2026-10-01" });
    await rt.runWorkers();
    expect((await claim(noConsent.id)).status).toBe("submitted");
    expect((await latestReview(noConsent.id)).autoApproval.reasons.join("\n")).toMatch(/no consent/);
    expect((await claim(noDocs.id)).status).toBe("submitted");
    expect((await latestReview(noDocs.id)).autoApproval.reasons).toContain("No documents are attached");
    expect(await triage(overLimit.id)).toBeUndefined();
  });

  it("decides nothing when an admin acted while the model was reviewing", async () => {
    const who = await newClient();
    const doc = randomUUID();
    await analysed(doc, who.userId);
    const { id } = await fileClaim(who, { documentIds: [doc] });
    model.during = async () => {
      await rt.app.inject({ method: "POST", url: `/v1/claims/${id}/transitions`, headers: await as(admin), payload: { to: "under_review" } });
    };
    await rt.runWorkers();
    const c = await claim(id);
    expect(c.status).toBe("under_review");
    expect(c.history.some((h: { actorId: string }) => h.actorId === "auto-approval")).toBe(false);
    expect((await latestReview(id)).autoApproval.reasons).toContain("The claim changed during automatic triage");
  });

  it("gives up after 24 hours of waiting for documents", async () => {
    const who = await newClient();
    const { id } = await fileClaim(who, { documentIds: [randomUUID()] });
    await rt.db.query("UPDATE claim_auto_triage SET queued_at = now() - interval '25 hours', due_at = now() WHERE claim_id = $1", [id]);
    await rt.runWorkers();
    expect(await triage(id)).toMatchObject({ done: true, outcome: { approved: false, reasons: ["Documents were not analysed within 24 hours"] } });
    expect(model.inputs).toHaveLength(0);
  });

  it("lets an admin reopen an approved, unpaid claim with a reason (AC-CLM-01)", async () => {
    const who = await newClient();
    const doc = randomUUID();
    await analysed(doc, who.userId);
    const { id } = await fileClaim(who, { documentIds: [doc] });
    await rt.runWorkers();
    expect((await claim(id)).status).toBe("approved");
    const reopen = async (u: typeof admin, payload: object) => rt.app.inject({ method: "POST", url: `/v1/claims/${id}/transitions`, headers: await as(u), payload });
    expect((await reopen(who, { to: "under_review", reason: "check" })).statusCode).toBe(403);
    expect((await reopen(admin, { to: "under_review" })).statusCode).toBe(422);
    const ok = await reopen(admin, { to: "under_review", reason: "Bill looks altered" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "under_review", approvedAmount: null });
    const audit = await rt.db.query("SELECT 1 FROM audit_log WHERE action = 'claim.reopened' AND resource_id = $1", [id]);
    expect(audit.rows).toHaveLength(1);
    expect((await reopen(admin, { to: "approved", approvedAmount: 5_000_00 })).json()).toMatchObject({ status: "approved", approvedAmount: 5_000_00 });
  });

  it("re-triages an edited claim, and drops it when edited above the limit", async () => {
    const who = await newClient();
    const doc = randomUUID();
    model.recommendation = "request_info";
    const { id } = await fileClaim(who, { documentIds: [doc] });
    await analysed(doc, who.userId);
    await rt.runWorkers();
    expect((await triage(id))!.done).toBe(true);
    const patch = async (payload: object) => rt.app.inject({ method: "PATCH", url: `/v1/claims/${id}`, headers: await as(who), payload });
    await patch({ amountClaimed: 7_000_00 });
    expect((await triage(id))!.done).toBe(false);
    await patch({ amountClaimed: LIMIT + 100 });
    expect(await triage(id)).toMatchObject({ done: true, outcome: { reasons: ["Edited above the automatic-approval limit"] } });
  });

  it("blocks approval when no model reviewed it, when it is turned off, or the AI raises any flag", () => {
    const input: ReviewInput = {
      claim: { claimNumber: "C", type: "other", incidentDate: "2026-11-20", description: "x".repeat(50), amountClaimed: 1_000_00, currency: "INR", documentCount: 1, status: "submitted", createdAt: "2026-11-21" },
      policy: { sumInsured: 1_00_000_00, startDate: "2025-01-01", endDate: null, status: "active", productName: null, coverages: [] },
      claimant: { name: "A B", age: 30, city: null, profileComplete: true },
      documents: [{ documentId: "d", status: "analysed", reason: null, documentType: "invoice_receipt", summary: "s", keyFacts: [], concerns: [], documentDate: null, incidentDate: null, issuer: null, referenceNumber: null, totalAmount: null, checks: { consented: true, analysed: true, nameMatchesClaimant: true, dobMatchesClaimant: null, incidentDateMatchesClaim: null, datedWithinPolicyPeriod: null } }],
      priorClaimsOnPolicy: [], claimHistory: [], statusHistory: [], notes: [], wording: [],
    };
    const ok = { source: "azure-openai" as const, model: "m", review: { summary: "s", missingInformation: [], riskFlags: [], recommendation: "approve" as const, suggestedApprovedAmount: null, rationale: "r", citations: [] } };
    const rulesOk = { ...ok, source: "rules" as const, model: null };
    expect(autoApprovalBlockers(input, rulesOk, sanitizeReview(ok, input), LIMIT)).toEqual([]);
    expect(autoApprovalBlockers(input, rulesOk, sanitizeReview(rulesOk, input), LIMIT)).toContain("No AI model reviewed the claim");
    expect(autoApprovalBlockers(input, rulesOk, sanitizeReview(ok, input), 0)).toContain("Automatic approval is turned off");
    const flagged = { ...ok, review: { ...ok.review, riskFlags: [{ flag: "Looks forged", severity: "high" as const }] } };
    expect(autoApprovalBlockers(input, rulesOk, sanitizeReview(flagged, input), LIMIT)).toContain("AI: Looks forged");
    // Found live: a medium concern (lump-sum benefit vs hospital bills) must also leave the claim for an assessor.
    const medium = { ...ok, review: { ...ok.review, riskFlags: [{ flag: "Benefit type unclear", severity: "medium" as const }] } };
    expect(autoApprovalBlockers(input, rulesOk, sanitizeReview(medium, input), LIMIT)).toContain("AI: Benefit type unclear");
    expect(autoApproveMaxFromEnv({ CLAIMS_AUTO_APPROVE_MAX: "25000" })).toBe(LIMIT);
    expect(autoApproveMaxFromEnv({})).toBe(0);
    expect(() => autoApproveMaxFromEnv({ CLAIMS_AUTO_APPROVE_MAX: "25k" })).toThrow(/whole number/);
  });
});

describe("[AC-AI-09] date of birth never reaches the claims model", () => {
  it("removes the date of birth in any spelling from what the document reader wrote", () => {
    const dob = "1990-04-12";
    expect(redactDateOfBirth("Bill for Casey Client (DOB 12/04/1990), admitted 2026-03-02.", [dob])).toBe("Bill for Casey Client ([date of birth removed]), admitted 2026-03-02.");
    for (const spelling of ["1990-04-12", "12-04-1990", "12.04.1990", "12/4/1990"]) expect(redactDateOfBirth(`born ${spelling}`, [dob])).not.toContain("1990");
    // A labelled date of birth that differs from the claimant's is removed too; other dates stay.
    expect(redactDateOfBirth("Date of birth: 03/07/1985. Discharged 05/03/2026.", [dob])).toBe("[date of birth removed]. Discharged 05/03/2026.");
  });

  it("documentContext redacts summary, facts and concerns and still compares the dates of birth", () => {
    const finding = {
      client_id: "c1", status: "analysed", reason: null,
      analysis: { documentType: "hospital_bill", summary: "Final bill for Casey Client (DOB 12/04/1990).", keyFacts: ["Patient born 12-04-1990"], concerns: ["DOB 1990-04-12 is handwritten"], personName: "Casey Client", personDateOfBirth: "1990-04-12", documentDate: null, incidentDate: "2026-03-02", totalAmount: 8_000_00 },
    };
    const d = documentContext("d1", finding, { clientId: "c1", incidentDate: "2026-03-02" }, { fullName: "Casey Client", dateOfBirth: "1990-04-12" }, { startDate: "2026-01-01", endDate: null });
    expect(JSON.stringify([d.summary, d.keyFacts, d.concerns])).not.toMatch(/1990/);
    expect(d.checks).toMatchObject({ nameMatchesClaimant: true, dobMatchesClaimant: true, incidentDateMatchesClaim: true, datedWithinPolicyPeriod: true });
  });
});
