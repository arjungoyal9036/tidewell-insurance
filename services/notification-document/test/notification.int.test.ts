import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, validateEvent, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildNotificationService, MockEmailProvider, sniffType } from "../src/app.ts";

let rt: ServiceRuntime;
let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
const email = new MockEmailProvider();
const admin = testUser("admin", { userId: SEED_USERS.admin.id });
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });
const as = async (u: typeof admin) => ({ authorization: `Bearer ${await keys.sign(u)}` });

const activated = (clientId: string, policyId = randomUUID()) =>
  createEnvelope("quote-policy", {
    eventType: "PolicyActivated",
    aggregateType: "Policy",
    aggregateId: policyId,
    aggregateVersion: 4,
    actor: { id: "system", role: "system" },
    correlationId: "t",
    payload: { policyId, policyNumber: "POL-2026-000001", clientId, productId: randomUUID(), productName: "Home <Standard>", sumInsured: 10_000_000, premium: 27_000, currency: "INR", coverages: [{ code: "BUILDINGS", name: "Buildings" }], startDate: "2026-01-01", endDate: "2027-01-01" },
  });

function multipart(file: Buffer, filename: string, fields: Record<string, string> = {}) {
  const boundary = "----test" + randomUUID();
  const parts = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  const payload = Buffer.concat([
    Buffer.from(parts.join("") + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

beforeAll(async () => {
  infra = testInfra();
  keys = await createTestKeys();
  rt = await buildNotificationService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, email });
  await rt.ready();
  for (const u of [admin, alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
});
afterAll(async () => rt.close());

describe("notifications", () => {
  it("[AC-NTF-01][AC-EVT-01] notifies the client and assigned agent in-app and by email; duplicates are ignored", async () => {
    const evt = activated(casey.userId);
    await infra.bus.publish(evt);
    infra.bus.redeliver(evt);
    await infra.bus.drain();
    const list = await rt.app.inject({ url: "/v1/notifications", headers: await as(casey) });
    expect(list.json().items.filter((n: { title: string }) => n.title.includes("POL-2026-000001"))).toHaveLength(1);
    expect((await rt.app.inject({ url: "/v1/notifications", headers: await as(alex) })).json().page.total).toBeGreaterThan(0);
    expect(email.sent.filter((m) => m.to === casey.email)).toHaveLength(1);
    await rt.relay.flush();
    const sent = infra.bus.published.filter((e) => e.eventType === "NotificationSent" && e.causationId === evt.eventId);
    expect(sent).toHaveLength(4); // client + agent × (in_app + email)
    sent.forEach(validateEvent);
  });

  it("[AC-NTF-01][AC-NTF-02] respects preferences; users only touch their own", async () => {
    await rt.app.inject({ method: "PUT", url: "/v1/notification-preferences", headers: await as(cameron), payload: { policy: { email: false, in_app: true } } });
    const before = email.sent.length;
    await infra.bus.publish(activated(cameron.userId));
    await infra.bus.drain();
    expect(email.sent.length).toBe(before);
    const mine = (await rt.app.inject({ url: "/v1/notifications", headers: await as(cameron) })).json().items[0];
    expect((await rt.app.inject({ method: "POST", url: `/v1/notifications/${mine.id}/read`, headers: await as(casey) })).statusCode).toBe(404);
    expect((await rt.app.inject({ method: "POST", url: `/v1/notifications/${mine.id}/read`, headers: await as(cameron) })).statusCode).toBe(200);
  });

  it("[AC-NTF-03][AC-AUTH-01] only admins manage templates and settings", async () => {
    const body = { subject: "Active: {{policyNumber}}", body: "Hi", enabled: true };
    expect((await rt.app.inject({ method: "PUT", url: "/v1/templates/PolicyActivated", headers: await as(alex), payload: body })).statusCode).toBe(403);
    expect((await rt.app.inject({ method: "PUT", url: "/v1/templates/PolicyActivated", headers: await as(admin), payload: body })).statusCode).toBe(200);
    expect((await rt.app.inject({ method: "PUT", url: "/v1/settings", headers: await as(admin), payload: { emailEnabled: false, fromAddress: "ops@insurance.local" } })).statusCode).toBe(200);
  });
});

describe("documents", () => {
  it("[AC-POL-02] policy documents are generated on activation and visible only to authorized users", async () => {
    const evt = activated(casey.userId);
    await infra.bus.publish(evt);
    await infra.bus.drain();
    const docs = (await rt.app.inject({ url: `/v1/documents?policyId=${evt.payload.policyId}`, headers: await as(casey) })).json();
    expect(docs.items).toHaveLength(1);
    const id = docs.items[0].id;
    const content = await rt.app.inject({ url: `/v1/documents/${id}/content`, headers: await as(alex) });
    expect(content.statusCode).toBe(200);
    expect(content.body).toContain("Home &#60;Standard&#62;");
    expect(content.headers["content-disposition"]).toContain("attachment");
    expect((await rt.app.inject({ url: `/v1/documents/${id}/content`, headers: await as(cameron) })).statusCode).toBe(404);
  });

  it("[AC-DOC-01] uploads are validated by magic bytes and size, and checksummed", async () => {
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(100, 1)]);
    const ok = multipart(pdf, "evidence.pdf");
    const res = await rt.app.inject({ method: "POST", url: "/v1/documents", headers: { ...(await as(casey)), ...ok.headers }, payload: ok.payload });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ contentType: "application/pdf", sizeBytes: pdf.length, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });

    const fake = multipart(Buffer.from("<script>alert(1)</script>"), "evil.pdf");
    expect((await rt.app.inject({ method: "POST", url: "/v1/documents", headers: { ...(await as(casey)), ...fake.headers }, payload: fake.payload })).statusCode).toBe(415);

    const big = multipart(Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(5 * 1024 * 1024 + 10)]), "big.pdf");
    expect((await rt.app.inject({ method: "POST", url: "/v1/documents", headers: { ...(await as(casey)), ...big.headers }, payload: big.payload })).statusCode).toBe(413);

    const cross = multipart(pdf, "x.pdf", { clientId: cameron.userId });
    expect((await rt.app.inject({ method: "POST", url: "/v1/documents", headers: { ...(await as(alex)), ...cross.headers }, payload: cross.payload })).statusCode).toBe(404);
  });

  it("sniffs supported types only", () => {
    expect(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffType(Buffer.from("GIF89a"))).toBeNull();
  });
});
