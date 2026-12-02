import type { Queryable, Row } from "./db.ts";
import { badRequest } from "./errors.ts";

export interface ListParams {
  limit: number;
  offset: number;
  orderBy: string;
}

export interface Page<T> {
  items: T[];
  page: { limit: number; offset: number; total: number };
}

type JsonSchema = Record<string, unknown>;

/** Querystring schema for list endpoints: pagination + sort + the endpoint's documented filters (AC-API-01). */
export function listQuerySchema(filters: Record<string, JsonSchema> = {}): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      offset: { type: "integer", minimum: 0, default: 0 },
      sort: { type: "string", pattern: "^[a-zA-Z]+:(asc|desc)$" },
      ...filters,
    },
  };
}

export function pageSchema(item: JsonSchema): JsonSchema {
  return {
    type: "object",
    required: ["items", "page"],
    properties: {
      items: { type: "array", items: item },
      page: {
        type: "object",
        required: ["limit", "offset", "total"],
        properties: { limit: { type: "integer" }, offset: { type: "integer" }, total: { type: "integer" } },
      },
    },
  };
}

/**
 * @param sortable maps API field → SQL column (allowlist). A stable tiebreaker on `id` is always appended.
 */
export function parseList(
  query: { limit?: number; offset?: number; sort?: string },
  sortable: Record<string, string>,
  defaultSort: string,
): ListParams {
  const [field, dir] = (query.sort ?? defaultSort).split(":") as [string, string];
  const col = sortable[field];
  if (!col) {
    throw badRequest(`Cannot sort by '${field}'`, [
      { path: "/sort", message: `allowed: ${Object.keys(sortable).join(", ")}` },
    ]);
  }
  return {
    limit: query.limit ?? 20,
    offset: query.offset ?? 0,
    orderBy: `${col} ${dir === "desc" ? "DESC" : "ASC"}, id ${dir === "desc" ? "DESC" : "ASC"}`,
  };
}

/** Accumulates WHERE predicates with positional parameters. */
export class Where {
  readonly clauses: string[] = [];
  readonly params: unknown[] = [];

  /** `sql` uses `?` for each value, e.g. where.add("created_at >= ?", from). Skipped when any value is undefined. */
  add(sql: string, ...values: unknown[]): this {
    if (values.some((v) => v === undefined)) return this;
    let i = 0;
    const text = sql.replace(/\?/g, () => {
      this.params.push(values[i++]);
      return `$${this.params.length}`;
    });
    this.clauses.push(text);
    return this;
  }

  /** Adds a predicate built by a function that pushes its own params (e.g. clientScope). */
  addRaw(build: (params: unknown[]) => string | null): this {
    const clause = build(this.params);
    if (clause) this.clauses.push(clause);
    return this;
  }

  toSql(): string {
    return this.clauses.length ? `WHERE ${this.clauses.join(" AND ")}` : "";
  }
}

export async function pageQuery<R extends Row, T>(
  q: Queryable,
  opts: { from: string; select?: string; where: Where; list: ListParams; map: (r: R) => T },
): Promise<Page<T>> {
  const where = opts.where.toSql();
  const params = opts.where.params;
  const total = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${opts.from} ${where}`, params);
  const rows = await q.query<R>(
    `SELECT ${opts.select ?? "*"} FROM ${opts.from} ${where} ORDER BY ${opts.list.orderBy}
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, opts.list.limit, opts.list.offset],
  );
  return {
    items: rows.rows.map(opts.map),
    page: { limit: opts.list.limit, offset: opts.list.offset, total: total.rows[0]?.n ?? 0 },
  };
}
