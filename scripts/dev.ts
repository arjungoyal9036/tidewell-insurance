// Runs the whole platform locally without Docker: six services (embedded Postgres in ./.data, in-memory bus)
// + gateway on :8080, and the Vite frontend on :5173. Usage: npm run dev
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { SEED_USERS, createLogger, formatMoney } from "@insurance/platform";
import { startSystem } from "../tests/e2e/system.ts";
import { describeClaimsAI } from "../services/claims/src/assistant.ts";
import { autoApproveMaxFromEnv } from "../services/claims/src/auto-triage.ts";
import { describeDocumentAnalyzer, documentAnalyzerFromEnv } from "../services/notification-document/src/document-ai.ts";
import { documentStoreFromEnv } from "../services/notification-document/src/storage.ts";

// AI and document-storage settings may live in the untracked .env. Only these keys are read here (the rest of .env is
// for Docker), and a variable already set in the shell wins.
const DEV_ENV = /^(CLAIMS_AI_MODE|CLAIMS_AUTO_APPROVE_MAX|DOCUMENT_AI_MODE|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|AZURE_OPENAI_[A-Z_]+|DOCUMENT_STORE|DOCUMENT_STORE_MIGRATE|AZURE_STORAGE_[A-Z_]+)$/;
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && DEV_ENV.test(m[1]!) && m[2] && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
}
const documents = await documentStoreFromEnv(process.env, createLogger("notification-document", process.env.LOG_LEVEL ?? "warn"));

const password = process.env.SEED_PASSWORD ?? `Dev-${randomBytes(6).toString("hex")}-1`;
mkdirSync(".data", { recursive: true });

// The key that encrypts stored signing keys must survive restarts, so it is generated once into the (untracked) .data dir.
const keyFile = ".data/dev-key-encryption-key";
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
const keyEncryptionKey = Buffer.from(readFileSync(keyFile, "utf8").trim(), "base64");

const autoApproveMaxPaise = autoApproveMaxFromEnv(process.env);
const sys = await startSystem({
  dataDir: ".data",
  gatewayPort: 8080,
  publicUrl: "http://localhost:5173",
  seedPassword: password,
  keyEncryptionKey,
  logLevel: process.env.LOG_LEVEL ?? "warn",
  documents,
  moveDocumentsToBlob: process.env.DOCUMENT_STORE_MIGRATE === "true",
  documentAnalyzer: documentAnalyzerFromEnv(process.env),
  autoApproveMaxPaise,
});
const vite = spawn("npm run dev -w frontend", { stdio: "inherit", shell: true, env: { ...process.env, GATEWAY_URL: sys.gatewayUrl } });

const lines = [
  "",
  "Insurance app is running:",
  "  App:      http://localhost:5173",
  `  Gateway:  ${sys.gatewayUrl}`,
  "",
  `Seed accounts (password: ${password}${process.env.SEED_PASSWORD ? "" : "  — set SEED_PASSWORD to choose your own"}):`,
  ...Object.values(SEED_USERS).map((u) => `  ${u.role.padEnd(6)} ${u.email}`),
  "",
  `AI claims agent: ${describeClaimsAI()}`,
  `Documents: ${documents.describe()}`,
  `Document reading (AI): ${describeDocumentAnalyzer()}`,
  `Automatic claim approval: ${autoApproveMaxPaise ? `up to ${formatMoney(autoApproveMaxPaise)}` : "off (set CLAIMS_AUTO_APPROVE_MAX in rupees to turn it on)"}`,
  "Note: the seed password only applies on first start; delete ./.data to reset.",
  "",
];
process.stdout.write(lines.join("\n") + "\n");

const stop = async () => {
  vite.kill();
  await sys.close();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
