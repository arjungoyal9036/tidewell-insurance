import type { Queryable, Row } from "@insurance/platform";

/**
 * Policy-wording retrieval for the claims assistant (AC-AI-05).
 *
 * customer-product owns product wording and publishes it in ProductUpdated; claims keeps a local, full-text indexed
 * copy (product_clauses). Retrieval is scoped in SQL to the products of the policies the caller may see, so the model
 * is never handed wording it should not cite. Lexical (Postgres FTS, english stemming) for now: the corpus is small,
 * deterministic in tests, and needs no extra provider. Swap retrieveWording() for a hybrid FTS + pgvector query if
 * phrasing gaps ("my ceiling caved in" vs "structure") start to matter.
 */

export interface WordingClause {
  /** Citation id, e.g. "HOME_STD-E2". Unique across products. */
  clauseId: string;
  productName: string;
  ref: string;
  kind: "coverage" | "exclusion" | "condition";
  coverageCode: string | null;
  title: string;
  text: string;
  /** For clauses tied to a coverage: whether the client's policy on that product includes it. Null otherwise. */
  includedInPolicy: boolean | null;
}

export interface PolicyScope {
  productId: string | null;
  coverageCodes: string[];
}

/** Words that appear in nearly every clause or question and would only add noise to the ranking. */
const NOISE = new Set([
  "the", "and", "for", "are", "was", "were", "has", "have", "had", "this", "that", "with", "from", "what", "when", "where", "which", "who", "how",
  "does", "did", "will", "would", "can", "could", "should", "may", "might", "you", "your", "our", "its", "not", "any", "all", "about", "there",
  "cover", "covers", "covered", "coverage", "policy", "policies", "claim", "claims", "claiming", "insurance", "insured", "insure", "pay", "paid",
  "pays", "payout", "get", "got", "want", "need", "please", "help", "tell", "know", "able", "just", "also", "some", "much", "many",
]);

/** Turns free text into a safe OR-query for to_tsquery: only [a-z] words, so user input can never inject tsquery syntax. */
export function toTsQuery(text: string, maxTerms = 24): string | null {
  const terms = [...new Set(text.toLowerCase().match(/[a-z]{3,24}/g) ?? [])].filter((w) => !NOISE.has(w)).slice(0, maxTerms);
  return terms.length ? terms.join(" | ") : null;
}

export async function retrieveWording(q: Queryable, scope: PolicyScope[], text: string, limit = 5): Promise<WordingClause[]> {
  const productIds = [...new Set(scope.map((s) => s.productId).filter((id): id is string => Boolean(id)))];
  const query = toTsQuery(text);
  if (!productIds.length || !query) return [];
  const { rows } = await q.query(
    `SELECT c.ref, c.kind, c.coverage_code, c.title, c.body, c.product_id, p.code AS product_code, p.name AS product_name,
            ts_rank_cd(c.tsv, query) AS rank
       FROM product_clauses c
       JOIN products p ON p.id = c.product_id,
            to_tsquery('english', $2) query
      WHERE c.product_id = ANY($1::uuid[]) AND c.tsv @@ query
      ORDER BY rank DESC, p.name, c.ref
      LIMIT $3`,
    [productIds, query, limit],
  );
  return rows.map((r: Row) => {
    const held = scope.filter((s) => s.productId === r.product_id).flatMap((s) => s.coverageCodes);
    return {
      clauseId: `${r.product_code}-${r.ref}`,
      productName: r.product_name,
      ref: r.ref,
      kind: r.kind,
      coverageCode: r.coverage_code,
      title: r.title,
      text: r.body,
      includedInPolicy: r.coverage_code ? held.includes(r.coverage_code) : null,
    };
  });
}

/** ProductUpdated projection: version-guarded, replaces the product's clauses with the newer wording. */
export async function applyProductUpdated(q: Queryable, e: { aggregateId: string; payload: Row }) {
  const p = e.payload;
  const { rows } = await q.query(
    `INSERT INTO products (id, code, name, version) VALUES ($1,$2,$3,$4)
     ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name, version = EXCLUDED.version
     WHERE products.version < EXCLUDED.version
     RETURNING id`,
    [e.aggregateId, p.code, p.name, p.version],
  );
  if (!rows.length) return; // duplicate or out-of-order older version
  await q.query("DELETE FROM product_clauses WHERE product_id = $1", [e.aggregateId]);
  for (const c of (p.clauses ?? []) as { ref: string; kind: string; coverageCode: string | null; title: string; text: string }[]) {
    await q.query("INSERT INTO product_clauses (product_id, ref, kind, coverage_code, title, body) VALUES ($1,$2,$3,$4,$5,$6)", [
      e.aggregateId,
      c.ref,
      c.kind,
      c.coverageCode,
      c.title,
      c.text,
    ]);
  }
}
