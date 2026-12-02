import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import type { Logger } from "@insurance/platform";
import type { BlobContainer } from "./storage.ts";

/** Azure Blob Storage container for document bytes (AC-DOC-02). The container is private; blobs are never public. */
export class AzureBlobContainer implements BlobContainer {
  private readonly client: ContainerClient;

  constructor(client: ContainerClient) {
    this.client = client;
  }

  /**
   * Connects from the environment and makes sure the container exists. With only data-plane RBAC (for example
   * Storage Blob Data Contributor on the container), creating it is not allowed, so a 403 there just means it must
   * already exist.
   */
  static async fromEnv(env: NodeJS.ProcessEnv, log: Logger): Promise<AzureBlobContainer> {
    const containerName = env.AZURE_STORAGE_CONTAINER || "documents";
    let service: BlobServiceClient;
    // An account URL means Entra ID auth (managed identity in Azure, `az login` locally) and wins over a connection string.
    if (env.AZURE_STORAGE_ACCOUNT_URL) {
      service = new BlobServiceClient(env.AZURE_STORAGE_ACCOUNT_URL, new DefaultAzureCredential());
    } else if (env.AZURE_STORAGE_CONNECTION_STRING) {
      service = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING);
    } else {
      throw new Error("DOCUMENT_STORE=azure-blob needs AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_URL");
    }
    const client = service.getContainerClient(containerName);
    try {
      // No `access` option: the container is created private.
      await client.createIfNotExists();
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 403) throw err;
      log.warn({ container: containerName }, "not allowed to create the blob container; assuming it already exists");
    }
    return new AzureBlobContainer(client);
  }

  async upload(name: string, data: Buffer, opts: { contentType: string; sha256: string }) {
    await this.client.getBlockBlobClient(name).uploadData(data, {
      blobHTTPHeaders: { blobContentType: opts.contentType, blobContentDisposition: "attachment" },
      metadata: { sha256: opts.sha256 },
    });
  }

  download(name: string): Promise<Buffer> {
    return this.client.getBlockBlobClient(name).downloadToBuffer();
  }

  async delete(name: string) {
    await this.client.getBlockBlobClient(name).deleteIfExists();
  }

  describe() {
    return `${this.client.accountName}/${this.client.containerName}`;
  }
}
