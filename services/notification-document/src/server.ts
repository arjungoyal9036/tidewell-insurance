import { env, envInt, runService } from "@insurance/platform";
import { buildNotificationService, MockEmailProvider } from "./app.ts";
import { documentAnalyzerFromEnv } from "./document-ai.ts";
import { documentStoreFromEnv } from "./storage.ts";

process.env.SERVICE_NAME ??= "notification-document";

if (env("EMAIL_PROVIDER", "mock") !== "mock") throw new Error("Only EMAIL_PROVIDER=mock is implemented");

await runService(
  async (deps) =>
    buildNotificationService({
      ...deps,
      email: new MockEmailProvider(),
      documents: await documentStoreFromEnv(process.env, deps.logger),
      moveExistingToBlob: process.env.DOCUMENT_STORE_MIGRATE === "true",
      analyzer: documentAnalyzerFromEnv(process.env),
    }),
  envInt("PORT", 3006),
);
