import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_USERS, createEnvelope, type ServiceRuntime } from "@insurance/platform";
import { createTestKeys, identityChanged, testInfra, testUser, type TestKeys } from "@insurance/platform/testing";
import { buildNotificationService, MockEmailProvider } from "../src/app.ts";
import {
  BlobDocumentStore,
  DbDocumentStore,
  documentStoreFromEnv,
  InMemoryBlobContainer,
  moveDocumentsToBlob,
  readDocument,
  sha256Hex,
  StorageUnavailableError,
} from "../src/storage.ts";

let rt: ServiceRuntime;
let keys: TestKeys;
let infra: ReturnType<typeof testInfra>;
const container = new InMemoryBlobContainer();
const alex = testUser("agent", { userId: SEED_USERS.agentAlex.id });
const casey = testUser("client", { userId: SEED_USERS.clientCasey.id, assignedAgentId: alex.userId });
const cameron = testUser("client", { userId: SEED_USERS.clientCameron.id });
const as = async (u: typeof casey) => ({ authorization: `Bearer ${await keys.sign(u)}` });
const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(200, 7)]);

function upload(file: Buffer, who: typeof casey) {
  const boundary = "----blob" + randomUUID();
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="water damage.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return as(who).then((h) => rt.app.inject({ method: "POST", url: "/v1/documents", headers: { ...h, "content-type": `multipart/form-data; boundary=${boundary}` }, payload }));
}

const activated = (clientId: string, policyId = randomUUID()) =>
  createEnvelope("quote-policy", {
    eventType: "PolicyActivated",
    aggregateType: "Policy",
    aggregateId: policyId,
    aggregateVersion: 4,
    actor: { id: "system", role: "system" },
    correlationId: "t",
    payload: { policyId, policyNumber: "POL-2026-000777", clientId, productId: randomUUID(), productName: "Home Standard", sumInsured: 10_000_000, premium: 27_000, currency: "INR", coverages: [{ code: "BUILDINGS", name: "Buildings" }], startDate: "2026-01-01", endDate: "2027-01-01" },
  });

beforeAll(async () => {
  infra = testInfra();
  keys = await createTestKeys();
  rt = await buildNotificationService({ db: infra.db, bus: infra.bus, verifier: keys.verifier, logger: infra.logger, email: new MockEmailProvider(), documents: new BlobDocumentStore(container) });
  await rt.ready();
  for (const u of [alex, casey, cameron]) await infra.bus.publish(identityChanged(u));
  await infra.bus.drain();
});
afterAll(async () => rt.close());

describe("[AC-DOC-02] document bytes in Azure Blob Storage", () => {
  it("stores uploads as private blobs named by ids, keeps only metadata in Postgres, and serves them back", async () => {
    const res = await upload(pdf, casey);
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const name = `claim-evidence/${casey.userId}/${id}`;
    expect(container.blobs.get(name)).toMatchObject({ contentType: "application/pdf", sha256: sha256Hex(pdf) });

    const row = (await rt.db.query("SELECT storage, blob_name, content FROM documents WHERE id = $1", [id])).rows[0]!;
    expect(row).toEqual({ storage: "azure-blob", blob_name: name, content: null });

    const content = await rt.app.inject({ url: `/v1/documents/${id}/content`, headers: await as(alex) });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload.equals(pdf)).toBe(true);
    expect(content.headers["content-disposition"]).toContain("attachment");
    // ownership checks are unchanged
    expect((await rt.app.inject({ url: `/v1/documents/${id}/content`, headers: await as(cameron) })).statusCode).toBe(404);
  });

  it("writes generated policy documents to a deterministic blob, once per policy", async () => {
    const evt = activated(casey.userId);
    await infra.bus.publish(evt);
    infra.bus.redeliver(evt);
    await infra.bus.drain();
    const docs = (await rt.app.inject({ url: `/v1/documents?policyId=${evt.payload.policyId}`, headers: await as(casey) })).json();
    expect(docs.items).toHaveLength(1);
    expect(container.blobs.has(`policy-documents/${casey.userId}/${evt.payload.policyId}.html`)).toBe(true);
    const html = await rt.app.inject({ url: `/v1/documents/${docs.items[0].id}/content`, headers: await as(casey) });
    expect(html.body).toContain("POL-2026-000777");
  });

  it("refuses to serve a blob that no longer matches its checksum", async () => {
    const id = (await upload(pdf, casey)).json().id as string;
    container.blobs.get(`claim-evidence/${casey.userId}/${id}`)!.data = Buffer.from("%PDF-tampered");
    const res = await rt.app.inject({ url: `/v1/documents/${id}/content`, headers: await as(casey) });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe("DOCUMENT_INTEGRITY_FAILED");
  });

  it("returns 503 and saves nothing when blob storage is down", async () => {
    const before = (await rt.db.query("SELECT count(*)::int AS n FROM documents")).rows[0]!.n;
    container.failUploads = true;
    try {
      const res = await upload(pdf, casey);
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe("DOCUMENT_STORE_UNAVAILABLE");
    } finally {
      container.failUploads = false;
    }
    expect((await rt.db.query("SELECT count(*)::int AS n FROM documents")).rows[0]!.n).toBe(before);
  });

  it("moves documents still held in Postgres into blob storage, once, and skips corrupt rows", async () => {
    const good = randomUUID();
    const bad = randomUUID();
    const insert = "INSERT INTO documents (id, kind, client_id, filename, content_type, size_bytes, sha256, content, uploaded_by) VALUES ($1,'claim_evidence',$2,'old.pdf','application/pdf',$3,$4,$5,'test')";
    await rt.db.query(insert, [good, casey.userId, pdf.length, sha256Hex(pdf), pdf]);
    await rt.db.query(insert, [bad, casey.userId, pdf.length, "0".repeat(64), pdf]);
    const store = new BlobDocumentStore(container);

    expect(await moveDocumentsToBlob(rt.db, store, rt.log)).toBe(1);
    expect(await moveDocumentsToBlob(rt.db, store, rt.log)).toBe(0);
    const rows = (await rt.db.query("SELECT id, storage FROM documents WHERE id = ANY($1::uuid[])", [[good, bad]])).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.storage]))).toEqual({ [good]: "azure-blob", [bad]: "db" });
    const content = await rt.app.inject({ url: `/v1/documents/${good}/content`, headers: await as(casey) });
    expect(content.rawPayload.equals(pdf)).toBe(true);
  });

  it("reports a blob document as unavailable when the service runs in database mode", async () => {
    await expect(readDocument(new DbDocumentStore(), { id: "x", storage: "azure-blob", blob_name: "a/b", sha256: "" })).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it("chooses the store from the environment", async () => {
    expect((await documentStoreFromEnv({}, rt.log)).kind).toBe("db");
    await expect(documentStoreFromEnv({ DOCUMENT_STORE: "s3" }, rt.log)).rejects.toThrow(/DOCUMENT_STORE/);
    await expect(documentStoreFromEnv({ DOCUMENT_STORE: "azure-blob" }, rt.log)).rejects.toThrow(/AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_URL/);
  });
});

// Runs against a real Azurite (or Azure) container only when a connection string is provided, e.g.
//   docker run -d -p 10000:10000 mcr.microsoft.com/azure-storage/azurite:3.34.0 azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck
//   AZURE_STORAGE_TEST_CONNECTION_STRING="UseDevelopmentStorage=true" npx vitest run services/notification-document
const live = process.env.AZURE_STORAGE_TEST_CONNECTION_STRING;
describe.skipIf(!live)("[AC-DOC-02] Azure SDK adapter against a live container", () => {
  it("uploads, downloads and deletes through the SDK, creating a private container", async () => {
    const store = await documentStoreFromEnv({ DOCUMENT_STORE: "azure-blob", AZURE_STORAGE_CONNECTION_STRING: live, AZURE_STORAGE_CONTAINER: `test-${Date.now()}` }, rt.log);
    const name = `claim-evidence/${randomUUID()}/${randomUUID()}`;
    const loc = await store.put(name, pdf, "application/pdf", sha256Hex(pdf));
    expect(loc).toEqual({ storage: "azure-blob", blob_name: name, content: null });
    expect((await store.getBlob(name)).equals(pdf)).toBe(true);
    await store.remove(loc);
    await expect(store.getBlob(name)).rejects.toThrow();
  });
});
