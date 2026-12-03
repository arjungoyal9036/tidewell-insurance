import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildClaimsService } from "../src/app.ts";
import {
  AzureOpenAIClaimsAI,
  RulesClaimsAI,
  claimsAIFromEnv,
  parseRupees,
  ResilientClaimsAI,
  type ChatInput,
  type ClaimsAI,
  type ReviewInput,
} from "../src/assistant.ts";
import { toTsQuery } from "../src/wording.ts";

const admin = testUser("admin", { userId: SEED_USERS.admin.id });
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });

/** Stand-in for Claude that returns hostile output, to prove the server-side guardrails. */
let lastHostileInput: ChatInput | null = null;
const hostileAI: ClaimsAI = {
  mode: "claude",
  async chat(input) {
    lastHostileInput = input;
    return {
      reply: "Sure!",
      source: "claude",
      draft: { policyId: randomUUID(), type: "fraud" as never, incidentDate: "yesterday", description: "x", amountClaimed: -5 },
      // The first retrieved clause (if any), one invented id, and one from a product the client does not hold.
      citations: [...input.wording.slice(0, 1).map((w) => w.clauseId), "HOME_STD-Z9", "SECRET_PRD-E1"],
    };
  },
  async review(input) {
    lastHostileReview = input;
    return {
      source: "claude",
      model: "test-model",
      review: {
        summary: "s",
        missingInformation: [],
        riskFlags: [],
        recommendation: "approve",
        suggestedApprovedAmount: 999_999_999,
        rationale: "r",
        citations: [...input.wording.slice(0, 1).map((w) => w.clauseId), "HOME_STD-Z9", "SECRET_PRD-E1"],
      },
    };
  },
};
let lastHostileReview: ReviewInput | null = null;

/** Review-input fields a provider test doesn't care about. */
const NO_EXTRAS = {
  claimant: { name: null, age: null, city: null, profileComplete: false },
  documents: [],
  priorClaimsOnPolicy: [],
  claimHistory: [],
  statusHistory: [],
  notes: [],
  wording: [],
} satisfies Partial<ReviewInput>;

let infra: ReturnType<typeof testInfra>;
let keys: TestKeys;
let rules: ServiceRuntime;
let hostile: ServiceRuntime;
const as = async (u: typeof admin) => ({ authorization: `Bearer ${await keys.sign(u)}` });

async function boot(ai: ClaimsAI) {
  infra = testInfra();
  const rt = await buildClaimsService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, ai });
  await rt.ready();
  for (const u of [admin, alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
  return { rt, bus: infra.bus };
}

async function activePolicy(
  rt: ServiceRuntime,
  bus: ReturnType<typeof testInfra>["bus"],
  clientId: string,
  startDate = "2020-01-01",
  product: { id: string; coverages: string[] } = { id: randomUUID(), coverages: [] },
) {
  const policyId = randomUUID();
  await rt.bus.publish(
    createEnvelope("quote-policy", {
      eventType: "PolicyActivated",
      aggregateType: "Policy",
      aggregateId: policyId,
      aggregateVersion: 4,
      actor: { id: "system", role: "system" },
      correlationId: "t",
      payload: { policyId, policyNumber: "POL-2026-000042", clientId, productId: product.id, productName: "Home", sumInsured: 1_000_000, premium: 1000, currency: "INR", coverages: product.coverages.map((code) => ({ code, name: code })), startDate, endDate: "2099-01-01" },
    }),
  );
  await bus.drain();
  return policyId;
}

let rulesBus: ReturnType<typeof testInfra>["bus"];
let hostileBus: ReturnType<typeof testInfra>["bus"];

beforeAll(async () => {
  keys = await createTestKeys();
  ({ rt: rules, bus: rulesBus } = await boot(new RulesClaimsAI()));
  ({ rt: hostile, bus: hostileBus } = await boot(hostileAI));
});
afterAll(async () => {
  await rules.close();
  await hostile.close();
});

const chat = async (rt: ServiceRuntime, who: typeof admin, messages: { role: string; content: string }[], clientId?: string) =>
  rt.app.inject({ method: "POST", url: "/v1/claims/assistant", headers: await as(who), payload: { messages, ...(clientId ? { clientId } : {}) } });

describe("claims assistant (chat)", () => {
  it("guides the client and builds a claim draft from the conversation (offline rules)", async () => {
    const policyId = await activePolicy(rules, rulesBus, casey.userId);
    const first = await chat(rules, casey, [{ role: "user", content: "I want to make a claim" }]);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ source: "rules" });
    expect(first.json().reply).toContain("date of the incident");

    const full = await chat(rules, casey, [
      { role: "user", content: "A pipe burst and flooded the kitchen on 2024-05-01, repairs cost ₹1,250.50" },
    ]);
    expect(full.json().draft).toEqual({ policyId, type: "damage", incidentDate: "2024-05-01", description: expect.stringContaining("pipe burst"), amountClaimed: 125_050 });
  });

  it("answers status questions from the client's own claims only", async () => {
    const policyId = await activePolicy(rules, rulesBus, casey.userId);
    await rules.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: { policyId, type: "theft", incidentDate: "2024-03-03", description: "Bike stolen from the garage", amountClaimed: 40_000 } });
    const res = await chat(rules, casey, [{ role: "user", content: "What's the status of my claim?" }]);
    expect(res.json().reply).toMatch(/CLM-\d{4}-\d{6} \(theft/);
  });

  it("[AC-AUTH-02] agents can use it only for assigned clients; admins cannot chat", async () => {
    expect((await chat(rules, alex, [{ role: "user", content: "hi" }], casey.userId)).statusCode).toBe(200);
    expect((await chat(rules, alex, [{ role: "user", content: "hi" }], cameron.userId)).statusCode).toBe(404);
    expect((await chat(rules, alex, [{ role: "user", content: "hi" }])).statusCode).toBe(422);
    expect((await chat(rules, admin, [{ role: "user", content: "hi" }], casey.userId)).statusCode).toBe(403);
  });

  it("strips invalid or foreign fields from AI-generated drafts", async () => {
    await activePolicy(hostile, hostileBus, casey.userId);
    const res = await chat(hostile, casey, [{ role: "user", content: "help" }]);
    expect(res.json()).toMatchObject({ source: "claude", draft: { policyId: null, type: null, incidentDate: null, amountClaimed: null } });
  });

  it("rejects malformed conversations", async () => {
    expect((await chat(rules, casey, [{ role: "assistant", content: "hello" }])).statusCode).toBe(422);
    expect((await chat(rules, casey, [])).statusCode).toBe(400);
  });
});

// ------------------------------------------------------------------ policy wording (RAG)

const HOME_ID = randomUUID();
const OTHER_ID = randomUUID();
const clause = (ref: string, kind: string, coverageCode: string | null, title: string, text: string) => ({ ref, kind, coverageCode, title, text });
const HOME_CLAUSES = [
  clause("C1", "coverage", "BUILDINGS", "Buildings", "Sudden and accidental damage to the structure, including escape of water from a burst or leaking pipe."),
  clause("C3", "coverage", "FLOOD", "Flood", "Damage caused by flood, storm surge or rising water entering your home from outside."),
  clause("E1", "exclusion", null, "Wear and tear", "We do not pay for gradual deterioration, damp, mould or water that seeped slowly over time."),
  clause("E2", "exclusion", null, "Flood without Flood cover", "Unless your policy includes Flood cover, we do not pay for damage caused by flood or rising water."),
];

function productUpdated(id: string, code: string, version: number, clauses: unknown[]) {
  return createEnvelope("customer-product", {
    eventType: "ProductUpdated",
    aggregateType: "Product",
    aggregateId: id,
    aggregateVersion: version,
    actor: { id: "system", role: "system" },
    correlationId: "t",
    payload: {
      productId: id,
      code,
      name: code === "HOME_STD" ? "Home Standard" : "Secret Product",
      description: null,
      status: "active",
      version,
      currency: "INR",
      bounds: { minSumInsured: 1, maxSumInsured: 10_000_000, minAge: 18, maxAge: 85, allowedTermMonths: [12] },
      coverages: [
        { id: randomUUID(), code: "BUILDINGS", name: "Buildings", description: null, required: true, premium: 1 },
        { id: randomUUID(), code: "FLOOD", name: "Flood", description: null, required: false, premium: 1 },
      ],
      clauses,
      pricing: { baseRatePerThousand: 1, ageBands: [{ minAge: 18, maxAge: 85, factor: 1 }], termFactors: { "12": 1 }, riskFactors: {} },
    },
  });
}

describe("[AC-AI-05] policy wording retrieval (RAG)", () => {
  const chris = testUser("client", { userId: SEED_USERS.clientChris.id, assignedAgentId: alex.userId });

  beforeAll(async () => {
    for (const [rt, bus] of [[rules, rulesBus], [hostile, hostileBus]] as const) {
      await rt.bus.publish(identityChanged(chris));
      await rt.bus.publish(productUpdated(HOME_ID, "HOME_STD", 2, HOME_CLAUSES));
      // Wording for a product these clients do not hold: it must never be retrieved for them.
      await rt.bus.publish(productUpdated(OTHER_ID, "SECRET_PRD", 1, [clause("E1", "exclusion", null, "Flood secret", "Flood flood flood secret wording.")]));
      await bus.drain();
    }
  });

  it("answers coverage questions from the client's own wording and cites the clauses", async () => {
    // Chris holds Home Standard with Buildings only (no Flood cover).
    await activePolicy(rules, rulesBus, chris.userId, "2020-01-01", { id: HOME_ID, coverages: ["BUILDINGS"] });
    const res = await chat(rules, chris, [{ role: "user", content: "Is flood damage to my kitchen covered?" }]);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const ids = body.citations.map((c: { clauseId: string }) => c.clauseId);
    expect(ids).toEqual(expect.arrayContaining(["HOME_STD-C3", "HOME_STD-E2"]));
    expect(ids.some((id: string) => id.startsWith("SECRET_PRD"))).toBe(false);
    expect(body.citations.find((c: { clauseId: string }) => c.clauseId === "HOME_STD-C3")).toMatchObject({ kind: "coverage", includedInPolicy: false, productName: "Home Standard" });
    expect(body.reply).toMatch(/Home Standard §(C3|E2)/);
    expect(body.reply).toContain("not included in your policy");
    expect(body.reply).toMatch(/assessor decides/);
  });

  it("says so instead of guessing when no wording matches", async () => {
    const res = await chat(rules, chris, [{ role: "user", content: "Is my parrot covered?" }]);
    expect(res.json()).toMatchObject({ citations: [], draft: null });
    expect(res.json().reply).toMatch(/couldn't find anything in your policy wording/);
  });

  it("[AC-AUTH-02] an agent gets wording only for an assigned client's products", async () => {
    // Alex is assigned Chris; Cameron (not assigned) stays 404 even with a coverage question.
    const ok = await chat(rules, alex, [{ role: "user", content: "Is a burst pipe covered?" }], chris.userId);
    expect(ok.json().citations.map((c: { clauseId: string }) => c.clauseId)).toContain("HOME_STD-C1");
    expect((await chat(rules, alex, [{ role: "user", content: "Is a burst pipe covered?" }], cameron.userId)).statusCode).toBe(404);
  });

  it("drops invented or foreign citations returned by the model", async () => {
    await activePolicy(hostile, hostileBus, chris.userId, "2020-01-01", { id: HOME_ID, coverages: ["BUILDINGS", "FLOOD"] });
    const res = await chat(hostile, chris, [{ role: "user", content: "Does my policy cover a burst pipe?" }]);
    // The model only ever sees wording for the client's own products...
    expect(lastHostileInput!.wording.length).toBeGreaterThan(0);
    expect(lastHostileInput!.wording.every((w) => w.clauseId.startsWith("HOME_STD-"))).toBe(true);
    expect(lastHostileInput!.wording[0]!.clauseId).toBe("HOME_STD-C1");
    // ...and the response keeps only citations that were retrieved for this question.
    expect(res.json().citations.map((c: { clauseId: string }) => c.clauseId)).toEqual(["HOME_STD-C1"]);
  });

  it("keeps only the newest wording version (idempotent, order-tolerant)", async () => {
    await rules.bus.publish(productUpdated(HOME_ID, "HOME_STD", 1, [clause("X1", "condition", null, "Stale", "Old wording")]));
    await rules.bus.publish(productUpdated(HOME_ID, "HOME_STD", 3, [...HOME_CLAUSES, clause("G1", "condition", null, "Assessment", "An assessor reviews every claim.")]));
    await rulesBus.drain();
    const { rows } = await rules.db.query("SELECT ref FROM product_clauses WHERE product_id = $1 ORDER BY ref", [HOME_ID]);
    expect(rows.map((r) => r.ref)).toEqual(["C1", "C3", "E1", "E2", "G1"]);
  });

  it("builds safe full-text queries from free text", () => {
    expect(toTsQuery("Is FLOOD damage covered?! ' | & !")).toBe("flood | damage");
    expect(toTsQuery("is it covered?")).toBeNull();
  });
});

describe("[AC-AI-06] AI claim review checks the policy wording", () => {
  const chris = testUser("client", { userId: SEED_USERS.clientChris.id, assignedAgentId: alex.userId });
  const review = async (rt: ServiceRuntime, id: string) => rt.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(admin) });

  async function homeClaim(rt: ServiceRuntime, bus: typeof rulesBus, coverages: string[], description: string) {
    const policyId = await activePolicy(rt, bus, chris.userId, "2020-01-01", { id: HOME_ID, coverages });
    const res = await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(chris), payload: { policyId, type: "damage", incidentDate: "2024-05-01", description, amountClaimed: 30_000 } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  it("flags coverage the policy lacks and exclusions that may apply, citing the clauses (offline rules)", async () => {
    const id = await homeClaim(rules, rulesBus, ["BUILDINGS"], "Heavy rain and rising water flooded the ground floor and ruined the floor tiles.");
    const res = await review(rules, id);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    const ids = body.citations.map((c: { clauseId: string }) => c.clauseId);
    expect(ids).toEqual(expect.arrayContaining(["HOME_STD-C3", "HOME_STD-E2"]));
    expect(ids.some((x: string) => x.startsWith("SECRET_PRD"))).toBe(false);
    expect(body.citations.find((c: { clauseId: string }) => c.clauseId === "HOME_STD-C3")).toMatchObject({ includedInPolicy: false, title: "Flood" });
    expect(body.riskFlags).toEqual(expect.arrayContaining([
      { flag: expect.stringMatching(/Home Standard §C3 Flood, which this policy does not include/), severity: "high" },
      { flag: expect.stringMatching(/exclusion Home Standard §E2/), severity: "medium" },
    ]));
    expect(body.recommendation).toBe("request_info");
    expect(body.rationale).toMatch(/Relevant wording: .*§C3 Flood/);
    // stored with the wording it relied on, and audited with the clause ids
    expect((await rules.app.inject({ url: `/v1/claims/${id}/ai-review`, headers: await as(admin) })).json().citations).toEqual(body.citations);
    const audit = await rules.db.query("SELECT details FROM audit_log WHERE action = 'claim.ai_review' AND resource_id = $1", [id]);
    expect(audit.rows[0]!.details.citations).toEqual(ids);
  });

  it("sends the model only this policy's wording and drops invented or foreign citations", async () => {
    const id = await homeClaim(hostile, hostileBus, ["BUILDINGS", "FLOOD"], "A burst pipe in the bathroom wall caused water damage to the structure.");
    const res = await review(hostile, id);
    expect(lastHostileReview!.wording.length).toBeGreaterThan(0);
    expect(lastHostileReview!.wording.every((w) => w.clauseId.startsWith("HOME_STD-"))).toBe(true);
    expect(lastHostileReview!.wording[0]!.clauseId).toBe("HOME_STD-C1");
    expect(res.json().citations.map((c: { clauseId: string }) => c.clauseId)).toEqual(["HOME_STD-C1"]);
  });

  it("returns an empty citation list when the product has no matching wording", async () => {
    const policyId = await activePolicy(rules, rulesBus, casey.userId);
    const claim = await rules.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: { policyId, type: "other", incidentDate: "2024-05-01", description: "Something unusual happened at home last week.", amountClaimed: 1_000 } });
    expect((await review(rules, claim.json().id)).json().citations).toEqual([]);
  });
});

describe("AI claim review (assessor triage)", () => {
  async function fileClaim(rt: ServiceRuntime, bus: typeof rulesBus, body: Record<string, unknown>, startDate?: string) {
    const policyId = await activePolicy(rt, bus, casey.userId, startDate);
    const res = await rt.app.inject({ method: "POST", url: "/v1/claims", headers: await as(casey), payload: { policyId, type: "damage", incidentDate: "2024-05-01", description: "Storm damaged the roof and water came into the attic over two nights.", amountClaimed: 30_000, ...body } });
    return res.json().id as string;
  }

  it("flags missing evidence and high amounts, is admin-only, stored and audited", async () => {
    const id = await fileClaim(rules, rulesBus, { amountClaimed: 900_000, description: "Roof damage." }, "2024-04-25");
    expect((await rules.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(casey) })).statusCode).toBe(403);
    expect((await rules.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(alex) })).statusCode).toBe(403);

    const res = await rules.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(admin) });
    expect(res.statusCode).toBe(201);
    const review = res.json();
    expect(review).toMatchObject({ source: "rules", recommendation: "request_info", suggestedApprovedAmount: null });
    expect(review.missingInformation.join(" ")).toMatch(/evidence/i);
    expect(review.riskFlags.map((f: { severity: string }) => f.severity)).toEqual(expect.arrayContaining(["high", "medium"]));

    const latest = await rules.app.inject({ url: `/v1/claims/${id}/ai-review`, headers: await as(admin) });
    expect(latest.json().recommendation).toBe("request_info");
    const audit = await rules.db.query("SELECT * FROM audit_log WHERE action = 'claim.ai_review' AND resource_id = $1", [id]);
    expect(audit.rows).toHaveLength(1);
    // advisory only: the claim itself is untouched
    const claim = await rules.app.inject({ url: `/v1/claims/${id}`, headers: await as(admin) });
    expect(claim.json().status).toBe("submitted");
  });

  it("caps any AI-suggested payout at the amount claimed", async () => {
    const id = await fileClaim(hostile, hostileBus, {});
    const res = await hostile.app.inject({ method: "POST", url: `/v1/claims/${id}/ai-review`, headers: await as(admin) });
    expect(res.json()).toMatchObject({ source: "claude", model: "test-model", suggestedApprovedAmount: 30_000 });
  });
});

describe("AI selection and resilience", () => {
  const AZURE = { AZURE_OPENAI_ENDPOINT: "https://example.openai.azure.com", AZURE_OPENAI_API_KEY: "test-key" };

  it("uses the offline engine without credentials and Claude when a key is set", () => {
    expect(claimsAIFromEnv(rules.log, {}).constructor.name).toBe("RulesClaimsAI");
    expect(claimsAIFromEnv(rules.log, { ANTHROPIC_API_KEY: "sk-test" }).constructor.name).toBe("ResilientClaimsAI");
    expect(claimsAIFromEnv(rules.log, { ANTHROPIC_API_KEY: "sk-test", CLAIMS_AI_MODE: "rules" }).constructor.name).toBe("RulesClaimsAI");
  });

  it("[AC-AI-04] picks Azure OpenAI when configured, and Claude first in auto mode", () => {
    expect(claimsAIFromEnv(rules.log, AZURE).mode).toBe("azure-openai");
    expect(claimsAIFromEnv(rules.log, { ...AZURE, ANTHROPIC_API_KEY: "sk-test" }).mode).toBe("claude");
    expect(claimsAIFromEnv(rules.log, { ...AZURE, ANTHROPIC_API_KEY: "sk-test", CLAIMS_AI_MODE: "azure-openai" }).mode).toBe("azure-openai");
    expect(() => claimsAIFromEnv(rules.log, { CLAIMS_AI_MODE: "azure-openai" })).toThrow(/AZURE_OPENAI_ENDPOINT/);
    expect(() => claimsAIFromEnv(rules.log, { CLAIMS_AI_MODE: "gpt" })).toThrow(/CLAIMS_AI_MODE/);
  });

  it("falls back to rules when Claude fails", async () => {
    const broken: ClaimsAI = { mode: "claude", chat: () => Promise.reject(new Error("503")), review: () => Promise.reject(new Error("503")) };
    const ai = new ResilientClaimsAI(broken, rules.log);
    const out = await ai.chat({ messages: [{ role: "user", content: "status?" }], policies: [], claims: [], wording: [], today: "2026-01-01" });
    expect(out.source).toBe("rules");
  });
});

describe("[AC-AI-04] Azure OpenAI provider (gpt-oss-20b), against a fake HTTP endpoint", () => {
  const cfg = { endpoint: "https://example.openai.azure.com/", apiKey: "test-key", deployment: "gpt-oss-20b" };
  const chatInput: ChatInput = { messages: [{ role: "user", content: "Is flood covered?" }], policies: [], claims: [], wording: [], today: "2026-01-01" };
  const completion = (content: string, finish = "stop") => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }), { status: 200 });
  type Call = { url: string; headers: Record<string, string>; body: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const recorder = (responses: Response[]) => {
    const calls: Call[] = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
      return responses.shift()!;
    };
    return { calls, fetchFn };
  };

  it("calls the v1 chat completions API with the key header, deployment and a strict JSON schema", async () => {
    const { calls, fetchFn } = recorder([completion(JSON.stringify({ reply: "See §C3.", draft: null, citations: ["HOME_STD-C3"] }))]);
    const out = await new AzureOpenAIClaimsAI(cfg, fetchFn).chat(chatInput);
    expect(out).toEqual({ reply: "See §C3.", draft: null, citations: ["HOME_STD-C3"], source: "azure-openai" });
    expect(calls[0]!.url).toBe("https://example.openai.azure.com/openai/v1/chat/completions");
    expect(calls[0]!.headers["api-key"]).toBe("test-key");
    expect(calls[0]!.body).toMatchObject({ model: "gpt-oss-20b", response_format: { type: "json_schema", json_schema: { name: "chat_answer", strict: true } } });
    expect(calls[0]!.body.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("Reasoning: low") });
    // user text and retrieved wording travel as delimited data, never in the system prompt
    expect(calls[0]!.body.messages[1].content).toMatch(/<policy_wording>[\s\S]*Is flood covered\?$/);
  });

  it("accepts an endpoint that already ends in /openai/v1, as the portal shows it", async () => {
    for (const endpoint of ["https://example.openai.azure.com/openai/v1", "https://example.openai.azure.com/openai/v1/", "https://example.openai.azure.com/openai"]) {
      const { calls, fetchFn } = recorder([completion(JSON.stringify({ reply: "ok", draft: null, citations: [] }))]);
      await new AzureOpenAIClaimsAI({ ...cfg, endpoint }, fetchFn).chat(chatInput);
      expect(calls[0]!.url).toBe("https://example.openai.azure.com/openai/v1/chat/completions");
    }
  });

  it("uses the classic deployments route when an api-version is set", async () => {
    const { calls, fetchFn } = recorder([completion(JSON.stringify({ reply: "ok", draft: null, citations: [] }))]);
    await new AzureOpenAIClaimsAI({ ...cfg, apiVersion: "2024-10-21" }, fetchFn).chat(chatInput);
    expect(calls[0]!.url).toBe("https://example.openai.azure.com/openai/deployments/gpt-oss-20b/chat/completions?api-version=2024-10-21");
  });

  it("retries in JSON mode when the deployment rejects json_schema, and validates the review shape", async () => {
    const reviewJson = { summary: "s", missingInformation: [], riskFlags: [{ flag: "f", severity: "low" }, { flag: 1, severity: "x" }], recommendation: "approve", suggestedApprovedAmount: 100, rationale: "r", citations: ["A-1", 7] };
    const { calls, fetchFn } = recorder([
      new Response(JSON.stringify({ error: { message: "response_format json_schema is not supported" } }), { status: 400 }),
      completion("```json\n" + JSON.stringify(reviewJson) + "\n```"),
    ]);
    const reviewInput: ReviewInput = {
      ...NO_EXTRAS,
      claim: { claimNumber: "CLM-1", type: "damage", incidentDate: "2026-01-01", description: "d", amountClaimed: 100, currency: "INR", documentCount: 1, status: "submitted", createdAt: "2026-01-02" },
      policy: { sumInsured: 1000, startDate: "2025-01-01", endDate: null, status: "active", productName: null, coverages: [] },
    };
    const out = await new AzureOpenAIClaimsAI(cfg, fetchFn).review(reviewInput);
    expect(calls[1]!.body.response_format).toEqual({ type: "json_object" });
    expect(calls[1]!.body.messages[0].content).toContain("Reasoning: high");
    expect(calls[1]!.body.messages[0].content).toContain('"suggestedApprovedAmount"');
    expect(out).toMatchObject({ source: "azure-openai", model: "gpt-oss-20b", review: { riskFlags: [{ flag: "f", severity: "low" }], citations: ["A-1"] } });
  });

  it("[AC-AI-07] sends amounts as rupee text next to labelled paise, never as a bare paise number", async () => {
    const { calls, fetchFn } = recorder([
      completion(JSON.stringify({ reply: "ok", draft: null, citations: [] })),
      completion(JSON.stringify({ summary: "s", missingInformation: [], riskFlags: [], recommendation: "request_info", suggestedApprovedAmount: null, rationale: "r", citations: [] })),
    ]);
    const ai = new AzureOpenAIClaimsAI(cfg, fetchFn);
    await ai.chat({
      ...chatInput,
      policies: [{ policyId: "p1", policyNumber: "POL-1", sumInsured: 500_000_000, currency: "INR", startDate: "2026-01-01", endDate: null, status: "active" }],
      claims: [{ claimNumber: "CLM-1", policyNumber: "POL-1", type: "theft", status: "submitted", amountClaimed: 3_000_000, approvedAmount: null, incidentDate: "2026-02-01", createdAt: "2026-02-02" }],
    });
    await ai.review({
      ...NO_EXTRAS,
      claim: { claimNumber: "CLM-1", type: "theft", incidentDate: "2026-02-01", description: "d", amountClaimed: 3_000_000, currency: "INR", documentCount: 0, status: "submitted", createdAt: "2026-02-02" },
      policy: { sumInsured: 500_000_000, startDate: "2026-01-01", endDate: null, status: "active", productName: null, coverages: [] },
      priorClaimsOnPolicy: [{ status: "paid", amountClaimed: 125_050, incidentDate: "2026-01-10" }],
    });
    const chatData = JSON.parse(/<account_data>\n(.*)\n<\/account_data>/.exec(calls[0]!.body.messages[1].content)![1]!);
    expect(chatData.policies[0]).toMatchObject({ sumInsured: "₹50,00,000", sumInsuredPaise: 500_000_000 });
    expect(chatData.claims[0]).toMatchObject({ amountClaimed: "₹30,000", amountClaimedPaise: 3_000_000, approvedAmount: null, approvedAmountPaise: null });

    const file = JSON.parse(/<claim_file>\n([\s\S]*)\n<\/claim_file>/.exec(calls[1]!.body.messages[1].content)![1]!);
    expect(file.claim).toMatchObject({ amountClaimed: "₹30,000", amountClaimedPaise: 3_000_000 });
    expect(file.policy).toMatchObject({ sumInsured: "₹50,00,000", sumInsuredPaise: 500_000_000 });
    expect(file.priorClaimsOnPolicy[0]).toMatchObject({ amountClaimed: "₹1,250.50", amountClaimedPaise: 125_050 });

    // No field without the Paise suffix carries a raw number of paise.
    for (const content of [calls[0]!.body.messages[1].content, calls[1]!.body.messages[1].content])
      expect(content).not.toMatch(/"(amountClaimed|approvedAmount|sumInsured)":\s*\d/);
    for (const call of calls) expect(call.body.messages[0].content).toMatch(/quote the rupee text exactly/);
  });

  it("falls back to the offline engine on bad output, truncation or an HTTP error", async () => {
    for (const bad of [completion('{"answer":"no reply field"}'), completion("{}", "length"), new Response("unauthorized", { status: 401 })]) {
      const { fetchFn } = recorder([bad]);
      const out = await new ResilientClaimsAI(new AzureOpenAIClaimsAI(cfg, fetchFn), rules.log).chat({ ...chatInput, messages: [{ role: "user", content: "status?" }] });
      expect(out.source).toBe("rules");
    }
  });
});

describe("rupee amounts", () => {
  it("parses ₹, Rs, rupees, lakh and crore into paise", () => {
    expect(parseRupees("it cost ₹1,25,000")).toBe(12_500_000);
    expect(parseRupees("about Rs 2500.50")).toBe(250_050);
    expect(parseRupees("40000 rupees")).toBe(4_000_000);
    expect(parseRupees("around 1.5 lakh")).toBe(15_000_000);
    expect(parseRupees("2 crore")).toBe(2_000_000_000);
    expect(parseRupees("no amount here")).toBeNull();
  });
});
