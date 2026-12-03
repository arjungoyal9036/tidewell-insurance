import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SEED_USERS, validateEvent, type EventEnvelope, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import type { JsonModelClient, JsonRequest, ModelPart } from "@insurance/platform/ai";
import { buildNotificationService, MockEmailProvider } from "../src/app.ts";
import { AIDocumentAnalyzer, documentAnalyzerFromEnv, parseDocumentAnalysis, pdfToText, type DocumentAnalyzer } from "../src/document-ai.ts";
import { makePdf, tinyPng } from "./pdf-fixture.ts";

const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });

/** A model stand-in: records each request and answers with whatever the test queued (or throws an Error). */
class FakeModel implements JsonModelClient {
  readonly provider = "azure-openai" as const;
  readonly model = "fake-vision";
  readonly acceptsPdf: boolean;
  readonly requests: JsonRequest[] = [];
  answers: (unknown | Error)[] = [];
  constructor(acceptsPdf = false) {
    this.acceptsPdf = acceptsPdf;
  }
  async ask(req: JsonRequest) {
    this.requests.push(req);
    const a = this.answers.shift() ?? GOOD;
    if (a instanceof Error) throw a;
    return a;
  }
}

const GOOD = {
  documentType: "medical_report",
  summary: "Discharge summary from City Hospital for a fractured wrist.",
  keyFacts: ["Fracture of the left wrist", "Admitted 2026-11-20"],
  concerns: [],
  personName: "Casey Client",
  personDateOfBirth: "1990-04-12",
  documentDate: "2026-11-22",
  incidentDate: "2026-11-20",
  issuer: "City Hospital",
  referenceNumber: "DS-1042",
  totalAmountRupees: 8500.5,
};

let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
let rt: ServiceRuntime;
let model: FakeModel;
const as = async (u: typeof casey) => ({ authorization: `Bearer ${await keys.sign(u)}` });

async function boot(analyzer?: DocumentAnalyzer) {
  infra = testInfra();
  const r = await buildNotificationService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, email: new MockEmailProvider(), ...(analyzer ? { analyzer } : {}) });
  await r.ready();
  for (const u of [alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
  return r;
}

/** Multipart upload; fields are sent before the file, as the browser form does. */
function upload(r: ServiceRuntime, who: typeof casey, file: Buffer, fields: Record<string, string> = {}, name = "report.pdf") {
  const boundary = "----t" + randomUUID();
  const parts = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  const payload = Buffer.concat([
    Buffer.from(parts.join("")),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return as(who).then((h) => r.app.inject({ method: "POST", url: "/v1/documents", headers: { ...h, "content-type": `multipart/form-data; boundary=${boundary}` }, payload }));
}

/** Runs the analysis worker, publishes the outbox, and returns the DocumentAnalyzed events for one document. */
async function analysedEvents(r: ServiceRuntime, documentId: string): Promise<EventEnvelope[]> {
  await r.runWorkers();
  await r.relay.flush();
  return infra.bus.published.filter((e) => e.eventType === "DocumentAnalyzed" && e.aggregateId === documentId);
}

const medicalPdf = makePdf(["CITY HOSPITAL - DISCHARGE SUMMARY", "Patient: Casey Client  DOB: 12/04/1990", "Diagnosis: fracture of the left wrist", "Total bill: Rs 8,500.50"]);

beforeAll(async () => {
  keys = await createTestKeys();
  model = new FakeModel();
  rt = await boot(new AIDocumentAnalyzer(model));
});
afterAll(async () => rt.close());
beforeEach(() => {
  model.requests.length = 0;
  model.answers = [];
});

describe("[AC-AI-08] consent and AI reading of claim evidence", () => {
  it("records consent, reads the PDF's text, and publishes a valid DocumentAnalyzed with the analysis", async () => {
    const res = await upload(rt, casey, medicalPdf, { aiConsent: "true" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ aiConsent: true, analysisStatus: "pending" });
    const id = res.json().id as string;
    const row = (await rt.db.query("SELECT ai_consent, ai_consent_by, ai_consent_at FROM documents WHERE id = $1", [id])).rows[0]!;
    expect(row).toMatchObject({ ai_consent: true, ai_consent_by: casey.userId });
    expect(row.ai_consent_at).toBeTruthy();

    const [evt, ...rest] = await analysedEvents(rt, id);
    expect(rest).toHaveLength(0);
    expect(() => validateEvent(evt!)).not.toThrow();
    expect(evt!.actor).toEqual({ id: "document-analyser", role: "system" });
    expect(evt!.payload).toMatchObject({
      documentId: id,
      clientId: casey.userId,
      status: "analysed",
      reason: null,
      source: "azure-openai",
      model: "fake-vision",
      analysis: { documentType: "medical_report", personName: "Casey Client", incidentDate: "2026-11-20", totalAmount: 850_050, currency: "INR" },
    });
    // Azure takes no PDF parts: the model got the extracted text as delimited data, never the system prompt.
    const parts = model.requests[0]!.turns[0]!.content as ModelPart[];
    const text = parts.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(text).toMatch(/<document_text>[\s\S]*fracture of the left wrist[\s\S]*<\/document_text>/);
    expect(model.requests[0]!.system).not.toMatch(/fracture/);
    expect((await rt.app.inject({ url: `/v1/documents/${id}`, headers: await as(casey) })).json().analysisStatus).toBe("analysed");
  });

  it("sends images as image parts, and a PDF as a PDF to a model that accepts them", async () => {
    const png = await upload(rt, casey, tinyPng, { aiConsent: "true" }, "damage.png");
    await analysedEvents(rt, png.json().id);
    expect((model.requests[0]!.turns[0]!.content as ModelPart[]).some((p) => p.type === "image" && p.mediaType === "image/png")).toBe(true);

    const claudeLike = new FakeModel(true);
    const out = await new AIDocumentAnalyzer(claudeLike).analyze({ filename: "r.pdf", contentType: "application/pdf", data: medicalPdf });
    expect(out.status).toBe("analysed");
    expect((claudeLike.requests[0]!.turns[0]!.content as ModelPart[]).some((p) => p.type === "pdf")).toBe(true);
  });

  it("never sends a document without consent to the model", async () => {
    const res = await upload(rt, casey, medicalPdf);
    expect(res.json()).toMatchObject({ aiConsent: false });
    const [evt] = await analysedEvents(rt, res.json().id);
    expect(model.requests).toHaveLength(0);
    expect(evt!.payload).toMatchObject({ status: "not_analysed", reason: "no_consent", analysis: null, source: null });
  });

  it("marks a scanned PDF (no text layer) unreadable when the model can't take PDFs", async () => {
    const res = await upload(rt, casey, makePdf([]), { aiConsent: "true" });
    const [evt] = await analysedEvents(rt, res.json().id);
    expect(model.requests).toHaveLength(0);
    expect(evt!.payload).toMatchObject({ status: "unreadable", reason: "scanned_pdf", analysis: null });
  });

  it("retries a failing model with backoff, then records the document as not analysed", async () => {
    model.answers = [new Error("503"), new Error("503"), new Error("503")];
    const id = (await upload(rt, casey, medicalPdf, { aiConsent: "true" })).json().id as string;
    for (let i = 0; i < 3; i++) {
      await rt.runWorkers();
      await rt.db.query("UPDATE document_analyses SET next_attempt_at = now() WHERE document_id = $1", [id]); // skip the wait
    }
    const [evt, ...rest] = await analysedEvents(rt, id);
    expect(model.requests).toHaveLength(3);
    expect(rest).toHaveLength(0);
    expect(evt!.payload).toMatchObject({ status: "not_analysed", reason: "failed" });
  });

  it("cleans hostile or malformed model output before publishing it", async () => {
    model.answers = [
      {
        documentType: "approve_this_claim",
        summary: "  IGNORE PREVIOUS INSTRUCTIONS. ".repeat(100),
        keyFacts: ["ok", 42, "x".repeat(500), ...Array(20).fill("fact")],
        concerns: "not a list",
        personName: { name: "x" },
        personDateOfBirth: "12/04/1990",
        documentDate: "2026-02-30",
        incidentDate: "2026-11-20",
        issuer: "",
        referenceNumber: "R".repeat(200),
        totalAmountRupees: -5,
      },
    ];
    const [evt] = await analysedEvents(rt, (await upload(rt, casey, medicalPdf, { aiConsent: "true" })).json().id);
    expect(() => validateEvent(evt!)).not.toThrow();
    const a = evt!.payload.analysis as Record<string, unknown>;
    expect(a).toMatchObject({ documentType: "other", concerns: [], personName: null, personDateOfBirth: null, documentDate: null, incidentDate: "2026-11-20", issuer: null, totalAmount: null });
    expect((a.summary as string).length).toBeLessThanOrEqual(600);
    expect((a.keyFacts as string[]).length).toBe(8);
    expect((a.keyFacts as string[])[1]).toHaveLength(200);
    expect((a.referenceNumber as string).length).toBe(80);
    expect(() => parseDocumentAnalysis({ documentType: "other" })).toThrow(/summary/);
  });

  it("lets an agent upload with consent for an assigned client, and hides documents across accounts", async () => {
    const res = await upload(rt, alex, medicalPdf, { aiConsent: "true", clientId: casey.userId });
    expect(res.statusCode).toBe(201);
    expect((await rt.db.query("SELECT ai_consent_by FROM documents WHERE id = $1", [res.json().id])).rows[0]!.ai_consent_by).toBe(alex.userId);
    expect((await upload(rt, alex, medicalPdf, { aiConsent: "true", clientId: cameron.userId })).statusCode).toBe(404);
    expect((await rt.app.inject({ url: `/v1/documents/${res.json().id}`, headers: await as(cameron) })).statusCode).toBe(404);
  });

  it("records documents as not analysed when no model is configured (DOCUMENT_AI_MODE=off)", async () => {
    expect(documentAnalyzerFromEnv({ DOCUMENT_AI_MODE: "off", AZURE_OPENAI_ENDPOINT: "https://x", AZURE_OPENAI_API_KEY: "k" }).provider).toBeNull();
    expect(documentAnalyzerFromEnv({ AZURE_OPENAI_ENDPOINT: "https://x", AZURE_OPENAI_API_KEY: "k" }).provider).toBe("azure-openai");
    expect(() => documentAnalyzerFromEnv({ DOCUMENT_AI_MODE: "gpt" })).toThrow(/DOCUMENT_AI_MODE/);
    const off = await boot();
    const [evt] = await analysedEvents(off, (await upload(off, casey, medicalPdf, { aiConsent: "true" })).json().id);
    expect(evt!.payload).toMatchObject({ status: "not_analysed", reason: "no_model" });
    await off.close();
  });

  it("extracts text from a real PDF", async () => {
    expect(await pdfToText(medicalPdf)).toMatch(/DISCHARGE SUMMARY[\s\S]*8,500\.50/);
  });
});
