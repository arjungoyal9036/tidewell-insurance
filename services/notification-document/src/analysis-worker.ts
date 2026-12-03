import { enqueueEvent, type Db, type Logger, type Queryable } from "@insurance/platform";
import type { DocumentAnalysis, DocumentAnalyzer } from "./document-ai.ts";
import { readDocument, type DocumentStore } from "./storage.ts";

export const MAX_ANALYSIS_ATTEMPTS = 3;
const ACTOR = { id: "document-analyser", role: "system" as const };

type Outcome = {
  status: "analysed" | "unreadable" | "not_analysed";
  reason: "no_consent" | "no_model" | "failed" | "scanned_pdf" | null;
  analysis: DocumentAnalysis | null;
  source: "claude" | "azure-openai" | null;
  model: string | null;
};

/** Records the outcome and publishes DocumentAnalyzed in one transaction; a no-op if another run finished it first. */
async function finish(db: Db, row: { document_id: string; client_id: string; correlation_id: string; attempts: number }, o: Outcome) {
  await db.tx(async (q: Queryable) => {
    const { rows } = await q.query(
      `UPDATE document_analyses SET status = $2, reason = $3, analysis = $4, source = $5, model = $6, analysed_at = now(), attempts = attempts + 1
       WHERE document_id = $1 AND status = 'pending' RETURNING analysed_at, attempts`,
      [row.document_id, o.status, o.reason, o.analysis ? JSON.stringify(o.analysis) : null, o.source, o.model],
    );
    if (!rows[0]) return;
    await enqueueEvent(q, "notification-document", {
      eventType: "DocumentAnalyzed",
      aggregateType: "Document",
      aggregateId: row.document_id,
      aggregateVersion: rows[0].attempts as number,
      actor: ACTOR,
      correlationId: row.correlation_id,
      payload: {
        documentId: row.document_id,
        clientId: row.client_id,
        status: o.status,
        reason: o.reason,
        analysis: o.analysis,
        source: o.source,
        model: o.model,
        analysedAt: new Date(rows[0].analysed_at as string).toISOString(),
      },
    });
  });
}

/**
 * One pass of the analysis queue (AC-AI-08): reads each due, pending upload and asks the model about it, outside any
 * transaction. No consent or no model: recorded straight away without a model call. Errors retry with backoff
 * (30 s, 60 s), then the document is recorded as not analysed.
 */
export async function analysePendingDocuments(db: Db, store: DocumentStore, analyzer: DocumentAnalyzer, log: Logger, batch = 5): Promise<number> {
  const { rows } = await db.query(
    `SELECT a.document_id, a.attempts, a.correlation_id, d.*
       FROM document_analyses a JOIN documents d ON d.id = a.document_id
      WHERE a.status = 'pending' AND a.next_attempt_at <= now()
      ORDER BY a.next_attempt_at LIMIT $1`,
    [batch],
  );
  for (const row of rows) {
    const r = row as { document_id: string; client_id: string; correlation_id: string; attempts: number; ai_consent: boolean; filename: string; content_type: string };
    const none = { analysis: null, source: null, model: null };
    if (!r.ai_consent) {
      await finish(db, r, { status: "not_analysed", reason: "no_consent", ...none });
      continue;
    }
    if (!analyzer.provider) {
      await finish(db, r, { status: "not_analysed", reason: "no_model", ...none });
      continue;
    }
    try {
      const data = await readDocument(store, row);
      const out = await analyzer.analyze({ filename: r.filename, contentType: r.content_type, data });
      await finish(db, r, out.status === "analysed" ? { ...out, reason: null } : { ...out, analysis: null });
    } catch (err) {
      const attempts = r.attempts + 1;
      log.warn({ err, documentId: r.document_id, attempts }, "document analysis failed");
      if (attempts >= MAX_ANALYSIS_ATTEMPTS) {
        await finish(db, r, { status: "not_analysed", reason: "failed", ...none });
      } else {
        await db.query(
          "UPDATE document_analyses SET attempts = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4::double precision) WHERE document_id = $1 AND status = 'pending'",
          [r.document_id, attempts, String(err).slice(0, 500), 30 * 2 ** (attempts - 1)],
        );
      }
    }
  }
  return rows.length;
}
