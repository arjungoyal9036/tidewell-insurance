import { createHash } from "node:crypto";
import type { Db, Logger, Row } from "@insurance/platform";

/**
 * Where document bytes live (AC-DOC-02). Metadata, ownership and the SHA-256 checksum always stay in the documents
 * table; only the bytes move. Two stores:
 *  - DbDocumentStore:        bytes in the documents.content column (default; tests and offline dev).
 *  - BlobDocumentStore:      bytes in a private Azure Blob Storage container; the row keeps blob_name.
 * Rows record their own storage, so a service in blob mode still serves older database rows, and
 * moveDocumentsToBlob() copies them over when asked.
 */

export type StorageKind = "db" | "azure-blob";

/** Columns a stored document contributes to its documents row. */
export interface StoredLocation {
  storage: StorageKind;
  blob_name: string | null;
  content: Buffer | null;
}

export interface DocumentStore {
  readonly kind: StorageKind;
  /** Saves the bytes under `name` and returns the columns to write. Idempotent for the same name and bytes. */
  put(name: string, data: Buffer, contentType: string, sha256: string): Promise<StoredLocation>;
  /** Removes what put() wrote (used to clean up when the database write fails). */
  remove(location: StoredLocation): Promise<void>;
  /** Reads the bytes of a blob this store wrote. */
  getBlob(blobName: string): Promise<Buffer>;
  /** One line for logs, without secrets. */
  describe(): string;
}

/** Minimal container API the blob store needs; the Azure SDK and an in-memory fake both implement it. */
export interface BlobContainer {
  upload(name: string, data: Buffer, opts: { contentType: string; sha256: string }): Promise<void>;
  download(name: string): Promise<Buffer>;
  delete(name: string): Promise<void>;
  describe(): string;
}

export class StorageUnavailableError extends Error {}
/** The bytes read back do not match the checksum recorded at upload: tampering or corruption. */
export class DocumentIntegrityError extends Error {}

export class DbDocumentStore implements DocumentStore {
  readonly kind = "db" as const;
  async put(_name: string, data: Buffer): Promise<StoredLocation> {
    return { storage: "db", blob_name: null, content: data };
  }
  async remove(): Promise<void> {}
  async getBlob(): Promise<Buffer> {
    throw new StorageUnavailableError("This document is in Azure Blob Storage, but the service is not configured for it (DOCUMENT_STORE=azure-blob)");
  }
  describe() {
    return "database (documents.content)";
  }
}

export class BlobDocumentStore implements DocumentStore {
  readonly kind = "azure-blob" as const;
  private readonly container: BlobContainer;
  constructor(container: BlobContainer) {
    this.container = container;
  }
  async put(name: string, data: Buffer, contentType: string, sha256: string): Promise<StoredLocation> {
    await this.container.upload(name, data, { contentType, sha256 });
    return { storage: "azure-blob", blob_name: name, content: null };
  }
  async remove(location: StoredLocation): Promise<void> {
    if (location.blob_name) await this.container.delete(location.blob_name);
  }
  getBlob(blobName: string): Promise<Buffer> {
    return this.container.download(blobName);
  }
  describe() {
    return `Azure Blob Storage (${this.container.describe()})`;
  }
}

/** Blob names carry ids only, never filenames or other personal data. */
export const blobNames = {
  evidence: (clientId: string, documentId: string) => `claim-evidence/${clientId}/${documentId}`,
  policy: (clientId: string, policyId: string) => `policy-documents/${clientId}/${policyId}.html`,
};

export const sha256Hex = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Reads a row's bytes from wherever they live and checks them against the stored checksum. */
export async function readDocument(store: DocumentStore, row: Row): Promise<Buffer> {
  const data = row.storage === "azure-blob" ? await store.getBlob(row.blob_name as string) : Buffer.from(row.content as Uint8Array);
  if (sha256Hex(data) !== row.sha256) throw new DocumentIntegrityError(`document ${row.id as string} failed its checksum`);
  return data;
}

/**
 * Copies documents still held in the database into the blob store, in batches, then clears their content column.
 * Safe to re-run or run on several instances: blob names are deterministic and each row moves at most once.
 */
export async function moveDocumentsToBlob(db: Db, store: DocumentStore, log: Logger, batchSize = 50): Promise<number> {
  if (store.kind !== "azure-blob") throw new Error("moveDocumentsToBlob needs DOCUMENT_STORE=azure-blob");
  let moved = 0;
  for (;;) {
    const { rows } = await db.query(
      "SELECT id, kind, client_id, policy_id, content_type, sha256, content FROM documents WHERE storage = 'db' ORDER BY created_at LIMIT $1",
      [batchSize],
    );
    if (!rows.length) break;
    let batchMoved = 0;
    for (const r of rows) {
      const data = Buffer.from(r.content as Uint8Array);
      if (sha256Hex(data) !== r.sha256) {
        log.error({ documentId: r.id }, "document checksum mismatch; left in the database");
        continue;
      }
      const name = r.kind === "policy_document" && r.policy_id ? blobNames.policy(r.client_id, r.policy_id) : blobNames.evidence(r.client_id, r.id);
      await store.put(name, data, r.content_type, r.sha256);
      const res = await db.query("UPDATE documents SET storage = 'azure-blob', blob_name = $2, content = NULL WHERE id = $1 AND storage = 'db'", [r.id, name]);
      batchMoved += res.rowCount;
    }
    moved += batchMoved;
    // Stop when the table is drained, or when nothing in this batch could move (e.g. checksum failures).
    if (rows.length < batchSize || batchMoved === 0) break;
  }
  if (moved) log.info({ moved }, "moved documents from the database to Azure Blob Storage");
  return moved;
}

/** In-memory container: used by tests, and handy to exercise blob mode without Azure. */
export class InMemoryBlobContainer implements BlobContainer {
  readonly blobs = new Map<string, { data: Buffer; contentType: string; sha256: string }>();
  failUploads = false;
  async upload(name: string, data: Buffer, opts: { contentType: string; sha256: string }) {
    if (this.failUploads) throw new Error("blob storage unavailable");
    this.blobs.set(name, { data: Buffer.from(data), ...opts });
  }
  async download(name: string) {
    const b = this.blobs.get(name);
    if (!b) throw new Error(`blob not found: ${name}`);
    return Buffer.from(b.data);
  }
  async delete(name: string) {
    this.blobs.delete(name);
  }
  describe() {
    return "in-memory";
  }
}

/**
 * DOCUMENT_STORE=db (default) | azure-blob. Blob mode uses AZURE_STORAGE_ACCOUNT_URL with DefaultAzureCredential when
 * set (managed identity in Azure, `az login` locally), otherwise AZURE_STORAGE_CONNECTION_STRING (Azurite, or an
 * account key). AZURE_STORAGE_CONTAINER defaults to "documents". The SDK loads only in blob mode.
 */
export async function documentStoreFromEnv(env: NodeJS.ProcessEnv, log: Logger): Promise<DocumentStore> {
  const mode = env.DOCUMENT_STORE ?? "db";
  if (mode === "db") return new DbDocumentStore();
  if (mode !== "azure-blob") throw new Error(`DOCUMENT_STORE must be db or azure-blob (got "${mode}")`);
  const { AzureBlobContainer } = await import("./storage-azure.ts");
  return new BlobDocumentStore(await AzureBlobContainer.fromEnv(env, log));
}
