/**
 * Provider-neutral transport for structured (JSON) model calls, shared by the claims assistant and the document
 * analyser. It only moves bytes: prompts, schemas and every server-side check of the output stay with the caller.
 * Imported from "@insurance/platform/ai" so services that don't use a model don't load the SDK.
 */
import Anthropic from "@anthropic-ai/sdk";

export type ModelProvider = "claude" | "azure-openai";

/** Part of a user turn. Images and PDFs are base64. Azure OpenAI chat completions take no PDFs: send their text. */
export type ModelPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/png" | "image/jpeg"; data: string }
  | { type: "pdf"; data: string };

export interface ModelTurn {
  role: "user" | "assistant";
  content: string | ModelPart[];
}

export interface JsonRequest {
  system: string;
  turns: ModelTurn[];
  schema: object;
  /** Schema name (Azure json_schema). */
  name: string;
  effort: "low" | "high";
}

export interface JsonModelClient {
  readonly provider: ModelProvider;
  readonly model: string;
  readonly acceptsPdf: boolean;
  /** One structured-output request: parsed JSON, or throws (callers fall back). */
  ask(req: JsonRequest): Promise<unknown>;
}

// --------------------------------------------------------------------------------------------- Claude

export const CLAUDE_MODEL = "claude-opus-5-5";

function claudeContent(content: ModelTurn["content"]) {
  if (typeof content === "string") return content;
  return content.map((p) => {
    if (p.type === "text") return { type: "text" as const, text: p.text };
    if (p.type === "image") return { type: "image" as const, source: { type: "base64" as const, media_type: p.mediaType, data: p.data } };
    return { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: p.data } };
  });
}

export class ClaudeJsonClient implements JsonModelClient {
  readonly provider = "claude" as const;
  readonly model = CLAUDE_MODEL;
  readonly acceptsPdf = true;
  private readonly client: Anthropic;

  constructor(client: Anthropic = new Anthropic()) {
    this.client = client;
  }

  async ask({ system, turns, schema, effort }: JsonRequest): Promise<unknown> {
    const response = await this.client.beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      system,
      messages: turns.map((t) => ({ role: t.role, content: claudeContent(t.content) })) as Anthropic.Beta.BetaMessageParam[],
      output_config: { effort, format: { type: "json_schema", schema: schema as Record<string, unknown> } },
      // On a safety-classifier refusal, let the API re-run the request on Anthropic's recommended fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (response.stop_reason === "refusal") throw new Error(`model refused (${response.stop_details?.category ?? "unknown"})`);
    if (response.stop_reason === "max_tokens") throw new Error("model output truncated");
    const text = response.content.find((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")?.text;
    if (!text) throw new Error("no text in model response");
    return JSON.parse(text);
  }
}

// --------------------------------------------------------------------------------------------- Azure OpenAI

export interface AzureOpenAIConfig {
  /** Resource endpoint, e.g. https://my-resource.openai.azure.com */
  endpoint: string;
  apiKey: string;
  /** Deployment (model) name, e.g. gpt-oss-20b. */
  deployment: string;
  /** Set to use the classic /deployments/{name}/chat/completions?api-version=… route instead of the v1 API. */
  apiVersion?: string;
  timeoutMs?: number;
}

/** Reads Azure OpenAI settings; null unless both the endpoint and the key are set. */
export function azureConfigFromEnv(env: NodeJS.ProcessEnv): AzureOpenAIConfig | null {
  if (!env.AZURE_OPENAI_ENDPOINT || !env.AZURE_OPENAI_API_KEY) return null;
  return {
    endpoint: env.AZURE_OPENAI_ENDPOINT,
    apiKey: env.AZURE_OPENAI_API_KEY,
    deployment: env.AZURE_OPENAI_DEPLOYMENT || "gpt-oss-20b",
    ...(env.AZURE_OPENAI_API_VERSION ? { apiVersion: env.AZURE_OPENAI_API_VERSION } : {}),
  };
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function azureContent(content: ModelTurn["content"]) {
  if (typeof content === "string") return content;
  return content.map((p) => {
    if (p.type === "text") return { type: "text", text: p.text };
    if (p.type === "image") return { type: "image_url", image_url: { url: `data:${p.mediaType};base64,${p.data}` } };
    throw new Error("Azure OpenAI chat completions do not accept PDF parts; send the PDF's text instead");
  });
}

/**
 * Azure OpenAI chat completions. Asks for strict json_schema output; if the deployment rejects that, it retries once in
 * JSON mode with the schema in the prompt. gpt-oss reads its reasoning level from the system prompt.
 */
export class AzureOpenAIJsonClient implements JsonModelClient {
  readonly provider = "azure-openai" as const;
  readonly acceptsPdf = false;
  private readonly cfg: AzureOpenAIConfig;
  private readonly fetch: Fetch;

  constructor(cfg: AzureOpenAIConfig, fetchFn: Fetch = (url, init) => fetch(url, init)) {
    this.cfg = cfg;
    this.fetch = fetchFn;
  }

  get model(): string {
    return this.cfg.deployment;
  }

  private url(): string {
    // Accept the resource URL with or without the /openai or /openai/v1 suffix the portal sometimes shows.
    const base = this.cfg.endpoint.replace(/\/+$/, "").replace(/\/openai(\/v1)?$/i, "");
    return this.cfg.apiVersion
      ? `${base}/openai/deployments/${encodeURIComponent(this.cfg.deployment)}/chat/completions?api-version=${encodeURIComponent(this.cfg.apiVersion)}`
      : `${base}/openai/v1/chat/completions`;
  }

  private post(body: Record<string, unknown>): Promise<Response> {
    return this.fetch(this.url(), {
      method: "POST",
      headers: { "content-type": "application/json", "api-key": this.cfg.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 60_000),
    });
  }

  async ask({ system, turns, schema, name, effort }: JsonRequest): Promise<unknown> {
    const systemText = `${system}\n\nReasoning: ${effort}`;
    const messages = turns.map((t) => ({ role: t.role, content: azureContent(t.content) }));
    const base = { model: this.cfg.deployment, max_completion_tokens: 8000 };
    let res = await this.post({
      ...base,
      messages: [{ role: "system", content: systemText }, ...messages],
      response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
    });
    if (res.status === 400) {
      const detail = await res.text();
      if (!/response_format|json_schema/i.test(detail)) throw new Error(`Azure OpenAI 400: ${detail.slice(0, 300)}`);
      res = await this.post({
        ...base,
        messages: [{ role: "system", content: `${systemText}\n\nRespond with only a JSON object that matches this JSON Schema:\n${JSON.stringify(schema)}` }, ...messages],
        response_format: { type: "json_object" },
      });
    }
    if (!res.ok) throw new Error(`Azure OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[] };
    const choice = data.choices?.[0];
    if (choice?.finish_reason === "length") throw new Error("model output truncated");
    if (choice?.finish_reason === "content_filter" || choice?.message?.refusal) throw new Error("model refused or output was filtered");
    const text = choice?.message?.content;
    if (!text) throw new Error("no text in model response");
    // Tolerate a fenced ```json block in JSON mode.
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  }
}

// --------------------------------------------------------------------------------------------- selection

/**
 * Picks a provider for a `<VAR>=auto|claude|azure-openai|<offValue>` setting. auto prefers Claude
 * (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN), then Azure OpenAI (AZURE_OPENAI_ENDPOINT + AZURE_OPENAI_API_KEY).
 * Returns null for "off" (or auto with no credentials).
 */
export function selectModelProvider(varName: string, offValue: string, env: NodeJS.ProcessEnv = process.env): ModelProvider | null {
  const mode = env[varName] ?? "auto";
  if (!["auto", "claude", "azure-openai", offValue].includes(mode)) throw new Error(`${varName} must be auto, claude, azure-openai or ${offValue} (got "${mode}")`);
  const azure = azureConfigFromEnv(env);
  if (mode === "azure-openai" && !azure) throw new Error(`${varName}=azure-openai needs AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY`);
  if (mode === offValue) return null;
  if (mode !== "auto") return mode as ModelProvider;
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return "claude";
  return azure ? "azure-openai" : null;
}

export function jsonModelClient(provider: ModelProvider, env: NodeJS.ProcessEnv = process.env): JsonModelClient {
  return provider === "claude" ? new ClaudeJsonClient() : new AzureOpenAIJsonClient(azureConfigFromEnv(env)!);
}
