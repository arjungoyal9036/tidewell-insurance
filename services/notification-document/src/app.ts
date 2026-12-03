import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import multipart from "@fastify/multipart";
import {
  AppError,
  ServiceRuntime,
  applyIdentityChanged,
  authorizeClientAccess,
  canAccessClient,
  clientScope,
  ctx,
  enqueueEvent,
  formatMoney,
  listQuerySchema,
  loadEventCatalog,
  loadMigrations,
  notFound,
  ownershipDenied,
  pageQuery,
  parseList,
  requireRole,
  unprocessable,
  Where,
  writeAudit,
  type Db,
  type EventBus,
  type EventEnvelope,
  type Logger,
  type Queryable,
  type Row,
  type TokenVerifier,
} from "@insurance/platform";
import { analysePendingDocuments } from "./analysis-worker.ts";
import { NoDocumentAnalyzer, type DocumentAnalyzer } from "./document-ai.ts";
import { blobNames, DbDocumentStore, DocumentIntegrityError, moveDocumentsToBlob, readDocument, sha256Hex, StorageUnavailableError, type DocumentStore } from "./storage.ts";

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const CATEGORIES = ["quote", "policy", "claim", "payment"] as const;
type Category = (typeof CATEGORIES)[number];
const DEFAULT_PREFS = Object.fromEntries(CATEGORIES.map((c) => [c, { email: true, in_app: true }]));

const categoryOf = (eventType: string): Category =>
  eventType.startsWith("Quote") ? "quote" : eventType.startsWith("Claim") ? "claim" : eventType.startsWith("Policy") ? "policy" : "payment";

/** AC-DOC-01: trust file content, not the declared type. */
export function sniffType(buf: Buffer): string | null {
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  return null;
}

const MONEY_FIELDS = new Set(["premium", "amount", "amountClaimed", "approvedAmount", "paidAmount", "totalPremium", "sumInsured"]);

export const render = (tpl: string, data: Record<string, unknown>) =>
  tpl.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => {
    const v = data[k];
    if (v === undefined || v === null) return "";
    return MONEY_FIELDS.has(k) && typeof v === "number" ? formatMoney(v) : String(v);
  });

/** Email adapter; the mock "sends" by recording the delivery row (inspect via GET /v1/deliveries). */
export interface EmailProvider {
  send(msg: { to: string; from: string; subject: string; body: string }): Promise<void>;
}
export class MockEmailProvider implements EmailProvider {
  readonly sent: { to: string; subject: string }[] = [];
  async send(msg: { to: string; subject: string }) {
    if (msg.to.endsWith("@bounce.test")) throw new Error("mailbox unavailable");
    this.sent.push({ to: msg.to, subject: msg.subject });
  }
}

const toDocument = (r: Row) => ({
  id: r.id,
  kind: r.kind,
  clientId: r.client_id,
  policyId: r.policy_id,
  filename: r.filename,
  contentType: r.content_type,
  sizeBytes: r.size_bytes,
  sha256: r.sha256,
  uploadedBy: r.uploaded_by,
  createdAt: r.created_at,
  // AC-AI-08. Policy documents are never analysed, so they have no status.
  aiConsent: Boolean(r.ai_consent),
  analysisStatus: (r.analysis_status as string | null | undefined) ?? null,
});

/** Columns for document metadata responses (no bytes). */
const DOC_COLUMNS =
  "d.id, d.kind, d.client_id, d.policy_id, d.filename, d.content_type, d.size_bytes, d.sha256, d.uploaded_by, d.created_at, d.ai_consent, a.status AS analysis_status";
const DOC_FROM = "documents d LEFT JOIN document_analyses a ON a.document_id = d.id";

function policyDocumentHtml(p: Record<string, unknown>): string {
  const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const money = (v: unknown) => formatMoney(Number(v));
  const covers = (p.coverages as { code: string; name: string }[]).map((c) => `<li>${esc(c.name)} (${esc(c.code)})</li>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Policy ${esc(p.policyNumber)}</title></head><body>
<h1>Policy schedule ${esc(p.policyNumber)}</h1><p>Product: ${esc(p.productName)}</p>
<p>Period: ${esc(p.startDate)} to ${esc(p.endDate)}</p><p>Sum insured: ${money(p.sumInsured)}</p>
<p>Premium: ${money(p.premium)}</p><h2>Coverages</h2><ul>${covers}</ul></body></html>`;
}

export interface Deps {
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  email: EmailProvider;
  logger?: Logger;
  /** Where document bytes are stored (AC-DOC-02); defaults to the documents table. */
  documents?: DocumentStore;
  /** In blob mode, copy documents still held in the database to blob storage in the background after start. */
  moveExistingToBlob?: boolean;
  /** Reads consented claim evidence (AC-AI-08); defaults to none (documents are recorded as not analysed). */
  analyzer?: DocumentAnalyzer;
}

export async function buildNotificationService(deps: Deps): Promise<ServiceRuntime> {
  const { db } = deps;
  const rt = new ServiceRuntime({
    service: "notification-document",
    description: "Notifications, preferences, templates, policy and claim documents",
    db: deps.db,
    bus: deps.bus,
    verifier: deps.verifier,
    ...(deps.logger ? { logger: deps.logger } : {}),
    migrations: loadMigrations(fileURLToPath(new URL("../migrations", import.meta.url))),
    bodyLimit: MAX_UPLOAD_BYTES + 64 * 1024,
  });
  await rt.init();
  const store = deps.documents ?? new DbDocumentStore();
  rt.log.info({ store: store.describe() }, "document storage");
  if (deps.moveExistingToBlob && store.kind === "azure-blob") {
    void moveDocumentsToBlob(db, store, rt.log).catch((err) => rt.log.error({ err }, "moving documents to blob storage failed; it resumes on the next start"));
  }
  await rt.app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 } });
  const analyzer = deps.analyzer ?? new NoDocumentAnalyzer();
  rt.log.info({ provider: analyzer.provider ?? "off" }, "document analysis");
  rt.addWorker("document-analysis", () => analysePendingDocuments(db, store, analyzer, rt.log));

  // ------------------------------------------------------------ events → notifications
  rt.on("IdentityChanged", async (e, q) => {
    await applyIdentityChanged(q, e);
  });
  rt.on("CustomerUpdated", async (e, q) => {
    await q.query("UPDATE principals SET display_name = $2 WHERE user_id = $1", [e.payload.customerId, e.payload.fullName]);
  });

  async function notify(q: Queryable, e: EventEnvelope) {
    const tpl = (await q.query("SELECT * FROM templates WHERE key = $1", [e.eventType])).rows[0];
    if (!tpl?.enabled) return;
    const clientId = e.payload.clientId as string;
    const client = (await q.query("SELECT * FROM principals WHERE user_id = $1", [clientId])).rows[0];
    const recipients = [clientId, client?.assigned_agent_id].filter(Boolean) as string[];
    const settings = (await q.query("SELECT * FROM settings WHERE id = 1")).rows[0]!;
    const category = categoryOf(e.eventType);
    const title = render(tpl.subject, e.payload);
    const body = render(tpl.body, e.payload);

    for (const userId of recipients) {
      const user = (await q.query("SELECT * FROM principals WHERE user_id = $1", [userId])).rows[0];
      const prefsRow = (await q.query("SELECT prefs FROM preferences WHERE user_id = $1", [userId])).rows[0];
      const prefs = { ...DEFAULT_PREFS, ...(prefsRow?.prefs ?? {}) }[category] as { email: boolean; in_app: boolean };
      const notificationId = randomUUID();
      const deliveries: { channel: "in_app" | "email"; error?: string }[] = [];
      if (prefs.in_app) {
        await q.query("INSERT INTO notifications (id, user_id, category, title, body, source_event_id) VALUES ($1,$2,$3,$4,$5,$6)", [notificationId, userId, category, title, body, e.eventId]);
        deliveries.push({ channel: "in_app" });
      }
      if (prefs.email && settings.email_enabled && user?.email) {
        try {
          await deps.email.send({ to: user.email, from: settings.from_address, subject: title, body });
          deliveries.push({ channel: "email" });
        } catch (err) {
          deliveries.push({ channel: "email", error: String(err).slice(0, 500) });
        }
      }
      for (const d of deliveries) {
        await q.query("INSERT INTO deliveries (id, notification_id, user_id, channel, status, recipient, error) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
          randomUUID(),
          notificationId,
          userId,
          d.channel,
          d.error ? "failed" : "sent",
          d.channel === "email" ? user?.email : null,
          d.error ?? null,
        ]);
        await enqueueEvent(q, "notification-document", {
          eventType: d.error ? "NotificationFailed" : "NotificationSent",
          aggregateType: "Notification",
          aggregateId: notificationId,
          aggregateVersion: 1,
          actor: { id: "system", role: "system" },
          correlationId: e.correlationId,
          causationId: e.eventId,
          payload: { notificationId, userId, channel: d.channel, templateKey: e.eventType, sourceEventId: e.eventId, ...(d.error ? { error: d.error } : {}) },
        });
      }
    }
  }

  const consumed = Object.entries(loadEventCatalog()).filter(([t, v]) => v.consumers.includes("notification-document") && t !== "IdentityChanged" && t !== "CustomerUpdated");
  for (const [type] of consumed) {
    rt.on(type, async (e, q) => {
      if (type === "PolicyActivated") {
        const html = Buffer.from(policyDocumentHtml(e.payload));
        const sha = sha256Hex(html);
        // Deterministic blob name: a redelivered event overwrites the same blob instead of adding a copy.
        const loc = await store.put(blobNames.policy(e.payload.clientId as string, e.payload.policyId as string), html, "text/html", sha);
        await q.query(
          `INSERT INTO documents (id, kind, client_id, policy_id, filename, content_type, size_bytes, sha256, content, storage, blob_name, uploaded_by)
           VALUES ($1,'policy_document',$2,$3,$4,'text/html',$5,$6,$7,$8,$9,'system') ON CONFLICT DO NOTHING`,
          [randomUUID(), e.payload.clientId, e.payload.policyId, `${e.payload.policyNumber}.html`, html.length, sha, loc.content, loc.storage, loc.blob_name],
        );
      }
      await notify(q, e);
    });
  }

  // ------------------------------------------------------------ routes
  const app = rt.app;
  const idParam = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };
  const audit = (q: Queryable, c: ReturnType<typeof ctx>, action: string, resourceType: string, resourceId: string, details = {}) =>
    writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action, resourceType, resourceId, outcome: "success", correlationId: c.correlationId, operationId: c.operationId, details });

  // Notifications are strictly per-user (AC-NTF-02).
  app.get("/v1/notifications", { schema: { tags: ["notifications"], querystring: listQuerySchema({ unread: { type: "boolean" }, category: { enum: [...CATEGORIES] } }) } }, async (req) => {
    const { principal } = ctx(req);
    const qs = req.query as Record<string, string | number | boolean | undefined>;
    const where = new Where().add("user_id = ?", principal.userId).add("category = ?", qs.category);
    if (qs.unread === true) where.add("read_at IS NULL");
    return pageQuery(db, {
      from: "notifications",
      where,
      list: parseList(qs as Record<string, never>, { createdAt: "created_at" }, "createdAt:desc"),
      map: (r) => ({ id: r.id, category: r.category, title: r.title, body: r.body, read: Boolean(r.read_at), createdAt: r.created_at }),
    });
  });

  app.post("/v1/notifications/:id/read", { schema: { tags: ["notifications"], params: idParam } }, async (req) => {
    const c = ctx(req);
    const { rowCount } = await db.query("UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2", [(req.params as { id: string }).id, c.principal.userId]);
    if (!rowCount) throw notFound("Notification");
    return { read: true, operationId: c.operationId };
  });

  const prefsSchema = {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(
      CATEGORIES.map((cat) => [cat, { type: "object", additionalProperties: false, required: ["email", "in_app"], properties: { email: { type: "boolean" }, in_app: { type: "boolean" } } }]),
    ),
  };
  app.get("/v1/notification-preferences", { schema: { tags: ["notifications"] } }, async (req) => {
    const { principal } = ctx(req);
    const row = (await db.query("SELECT prefs FROM preferences WHERE user_id = $1", [principal.userId])).rows[0];
    return { ...DEFAULT_PREFS, ...(row?.prefs ?? {}) };
  });
  app.put("/v1/notification-preferences", { schema: { tags: ["notifications"], body: prefsSchema } }, async (req) => {
    const c = ctx(req);
    const prefs = { ...DEFAULT_PREFS, ...(req.body as object) };
    await db.query("INSERT INTO preferences (user_id, prefs) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()", [c.principal.userId, JSON.stringify(prefs)]);
    return { ...prefs, operationId: c.operationId };
  });

  // Admin configuration (AC-NTF-03).
  app.get("/v1/templates", { schema: { tags: ["admin"] } }, async (req) => {
    requireRole(req, "admin");
    return { items: (await db.query("SELECT key, subject, body, enabled, updated_at FROM templates ORDER BY key")).rows };
  });
  app.put(
    "/v1/templates/:key",
    {
      schema: {
        tags: ["admin"],
        params: { type: "object", required: ["key"], properties: { key: { type: "string", pattern: "^[A-Za-z]{3,60}$" } } },
        body: { type: "object", additionalProperties: false, required: ["subject", "body", "enabled"], properties: { subject: { type: "string", minLength: 1, maxLength: 200 }, body: { type: "string", minLength: 1, maxLength: 4000 }, enabled: { type: "boolean" } } },
      },
    },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "admin");
      const { key } = req.params as { key: string };
      const b = req.body as { subject: string; body: string; enabled: boolean };
      return db.tx(async (q) => {
        const { rows } = await q.query("UPDATE templates SET subject=$2, body=$3, enabled=$4, updated_at=now() WHERE key=$1 RETURNING key, subject, body, enabled", [key, b.subject, b.body, b.enabled]);
        if (!rows[0]) throw notFound("Template");
        await audit(q, c, "template.update", "Template", key);
        return { ...rows[0], operationId: c.operationId };
      });
    },
  );
  app.get("/v1/settings", { schema: { tags: ["admin"] } }, async (req) => {
    requireRole(req, "admin");
    const s = (await db.query("SELECT * FROM settings WHERE id = 1")).rows[0]!;
    return { emailEnabled: s.email_enabled, fromAddress: s.from_address };
  });
  app.put(
    "/v1/settings",
    { schema: { tags: ["admin"], body: { type: "object", additionalProperties: false, required: ["emailEnabled", "fromAddress"], properties: { emailEnabled: { type: "boolean" }, fromAddress: { type: "string", format: "email" } } } } },
    async (req) => {
      const c = ctx(req);
      requireRole(req, "admin");
      const b = req.body as { emailEnabled: boolean; fromAddress: string };
      await db.tx(async (q) => {
        await q.query("UPDATE settings SET email_enabled = $1, from_address = $2 WHERE id = 1", [b.emailEnabled, b.fromAddress]);
        await audit(q, c, "settings.update", "Settings", "1", b);
      });
      return { ...b, operationId: c.operationId };
    },
  );
  app.get("/v1/deliveries", { schema: { tags: ["admin"], querystring: listQuerySchema({ status: { enum: ["sent", "failed"] }, channel: { enum: ["email", "in_app"] } }) } }, async (req) => {
    requireRole(req, "admin");
    const qs = req.query as Record<string, string | number | undefined>;
    return pageQuery(db, {
      from: "deliveries",
      where: new Where().add("status = ?", qs.status).add("channel = ?", qs.channel),
      list: parseList(qs, { createdAt: "created_at" }, "createdAt:desc"),
      map: (r) => ({ id: r.id, notificationId: r.notification_id, userId: r.user_id, channel: r.channel, status: r.status, recipient: r.recipient, error: r.error, createdAt: r.created_at }),
    });
  });

  // Documents (AC-POL-02, AC-DOC-01).
  app.get(
    "/v1/documents",
    { schema: { tags: ["documents"], querystring: listQuerySchema({ kind: { enum: ["policy_document", "claim_evidence"] }, policyId: { type: "string", format: "uuid" }, clientId: { type: "string", format: "uuid" } }) } },
    async (req) => {
      const { principal } = ctx(req);
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where().addRaw((p) => clientScope(principal, "d.client_id", p)).add("d.kind = ?", qs.kind).add("d.policy_id = ?", qs.policyId).add("d.client_id = ?", qs.clientId);
      return pageQuery(db, { from: DOC_FROM, select: DOC_COLUMNS, where, list: parseList(qs, { createdAt: "d.created_at" }, "createdAt:desc"), map: toDocument });
    },
  );

  async function loadDocument(req: Parameters<typeof ctx>[0], withContent = false) {
    const { principal } = ctx(req);
    const cols = withContent ? "d.*" : DOC_COLUMNS;
    const r = (await db.query(`SELECT ${cols} FROM ${DOC_FROM} WHERE d.id = $1`, [(req.params as { id: string }).id])).rows[0];
    if (!r) throw notFound("Document");
    if (!(await canAccessClient(db, principal, r.client_id))) throw ownershipDenied("Document");
    return r;
  }

  app.get("/v1/documents/:id", { schema: { tags: ["documents"], params: idParam } }, async (req) => toDocument(await loadDocument(req)));

  app.get("/v1/documents/:id/content", { schema: { tags: ["documents"], params: idParam } }, async (req, reply) => {
    const d = await loadDocument(req, true);
    let data: Buffer;
    try {
      data = await readDocument(store, d);
    } catch (err) {
      if (err instanceof StorageUnavailableError) throw new AppError(503, "DOCUMENT_STORE_UNAVAILABLE", err.message);
      rt.log.error({ err, documentId: d.id }, "could not read document");
      if (err instanceof DocumentIntegrityError) throw new AppError(500, "DOCUMENT_INTEGRITY_FAILED", "The stored document does not match its checksum");
      throw new AppError(503, "DOCUMENT_STORE_UNAVAILABLE", "Document storage is unavailable; try again shortly");
    }
    reply
      .header("content-type", d.content_type)
      .header("content-disposition", `attachment; filename="${String(d.filename).replace(/[^\w.-]/g, "_")}"`)
      .header("cache-control", "private, no-store");
    return data;
  });

  app.post("/v1/documents", { schema: { tags: ["documents"], consumes: ["multipart/form-data"] } }, async (req, reply) => {
    const c = ctx(req);
    requireRole(req, "client", "agent");
    if (!req.isMultipart()) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Use multipart/form-data with a 'file' field");
    const file = await req.file();
    if (!file) throw unprocessable("A file is required", [{ path: "/file", message: "required" }]);
    const buf = await file.toBuffer().catch((err: { code?: string }) => {
      if (err.code === "FST_REQ_FILE_TOO_LARGE") throw new AppError(413, "PAYLOAD_TOO_LARGE", "Files must be 5 MiB or smaller");
      throw err;
    });
    const field = (name: string) => {
      const f = file.fields[name] as { value?: string } | undefined;
      return f?.value;
    };
    const type = sniffType(buf);
    if (!type) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Only PDF, PNG and JPEG files are accepted");
    const clientId = field("clientId") ?? (c.principal.role === "client" ? c.principal.userId : undefined);
    if (!clientId || !/^[0-9a-f-]{36}$/i.test(clientId)) throw unprocessable("clientId is required", [{ path: "/clientId", message: "required for agents" }]);
    await authorizeClientAccess(db, c.principal, clientId, "Client");
    const filename = (file.filename || "upload").replace(/[^\w. -]/g, "_").slice(0, 120);
    const id = randomUUID();
    const sha = sha256Hex(buf);
    // Bytes first, then the row: the table never points at a blob that doesn't exist.
    const loc = await store.put(blobNames.evidence(clientId, id), buf, type, sha).catch((err: unknown) => {
      rt.log.error({ err }, "document upload to storage failed");
      throw new AppError(503, "DOCUMENT_STORE_UNAVAILABLE", "Document storage is unavailable; try again shortly");
    });
    // AC-AI-08: the AI may read this file only if the uploader ticked consent (an agent confirms the client agreed).
    // The field must come before the file in the form, as multipart fields after the file aren't read.
    const aiConsent = field("aiConsent") === "true";
    let rows: Row[];
    try {
      rows = await db.tx(async (q) => {
        const inserted = await q.query(
          `INSERT INTO documents (id, kind, client_id, filename, content_type, size_bytes, sha256, content, storage, blob_name, uploaded_by, ai_consent, ai_consent_by, ai_consent_at)
           VALUES ($1,'claim_evidence',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           RETURNING id, kind, client_id, policy_id, filename, content_type, size_bytes, sha256, uploaded_by, created_at, ai_consent`,
          [id, clientId, filename, type, buf.length, sha, loc.content, loc.storage, loc.blob_name, c.principal.userId, aiConsent, aiConsent ? c.principal.userId : null, aiConsent ? new Date().toISOString() : null],
        );
        // Every upload gets a result event, so claims never waits on a document that will never be read.
        await q.query("INSERT INTO document_analyses (document_id, correlation_id) VALUES ($1, $2)", [id, c.correlationId]);
        return inserted.rows.map((r) => ({ ...r, analysis_status: "pending" }));
      });
    } catch (err) {
      await store.remove(loc).catch((cleanupErr: unknown) => rt.log.warn({ err: cleanupErr, blob: loc.blob_name }, "could not remove an orphaned blob"));
      throw err;
    }
    reply.status(201);
    return { ...toDocument(rows[0]!), operationId: c.operationId };
  });

  return rt;
}
