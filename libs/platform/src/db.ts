import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  /** Runs fn in a single transaction; commits on resolve, rolls back on throw. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Executes a multi-statement script without parameters (migrations). */
  exec(sql: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

// Type OIDs: int8, date, timestamptz, timestamp. Money is stored as bigint minor units; we parse it to a JS
// number (paise; safe up to 2^53). Dates stay ISO strings so no timezone conversion ever happens implicitly.
const INT8 = 20;
const DATE = 1082;
const TIMESTAMPTZ = 1184;
const TIMESTAMP = 1114;
const toIso = (v: string) => new Date(v.includes("T") || v.endsWith("Z") ? v : v.replace(" ", "T")).toISOString();

pg.types.setTypeParser(INT8, (v) => Number(v));
pg.types.setTypeParser(DATE, (v) => v);
pg.types.setTypeParser(TIMESTAMPTZ, (v) => new Date(v).toISOString());
pg.types.setTypeParser(TIMESTAMP, (v) => toIso(v + "Z"));

class PgDb implements Db {
  private readonly pool: pg.Pool;
  constructor(connectionString: string, max: number) {
    this.pool = new pg.Pool({
      connectionString,
      max,
      ssl: process.env.DATABASE_SSL === "require" ? { rejectUnauthorized: true } : undefined,
    });
  }
  async query<T extends Row>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const r = await this.pool.query(sql, params);
    return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
  }
  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const q: Queryable = {
        query: async <R extends Row>(sql: string, params: unknown[] = []) => {
          const r = await client.query(sql, params);
          return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
        },
      };
      const out = await fn(q);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }
  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PgliteDb implements Db {
  private readonly pg: PGlite;
  constructor(dataDir: string | undefined) {
    this.pg = new PGlite({
      ...(dataDir ? { dataDir } : {}),
      parsers: {
        [INT8]: (v: string) => Number(v),
        [DATE]: (v: string) => v,
        [TIMESTAMPTZ]: (v: string) => new Date(v).toISOString(),
        [TIMESTAMP]: (v: string) => toIso(v + "Z"),
      },
    });
  }
  async query<T extends Row>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const r = await this.pg.query<T>(sql, params);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  }
  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (t) =>
      fn({
        query: async <R extends Row>(sql: string, params: unknown[] = []) => {
          const r = await t.query<R>(sql, params);
          return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
        },
      }),
    );
  }
  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }
  async ping(): Promise<void> {
    await this.pg.query("SELECT 1");
  }
  async close(): Promise<void> {
    await this.pg.close();
  }
}

/**
 * DATABASE_URL forms:
 *  - postgres://user:pass@host:5432/db   (production / docker-compose)
 *  - pglite://memory                      (tests, in-process harness)
 *  - pglite://./.data/identity            (local persistent embedded database)
 */
export function createDb(url: string, opts: { poolSize?: number } = {}): Db {
  if (url.startsWith("pglite://")) {
    const target = url.slice("pglite://".length);
    return new PgliteDb(target === "memory" ? undefined : path.resolve(target));
  }
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) return new PgDb(url, opts.poolSize ?? 10);
  throw new Error("DATABASE_URL must start with postgres:// or pglite://");
}

export interface Migration {
  name: string;
  sql: string;
}

export function loadMigrations(dir: string): Migration[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => ({ name: f, sql: fs.readFileSync(path.join(dir, f), "utf8") }));
}

/** Applies pending migrations in order, inside one transaction guarded by an advisory lock (safe with replicas). */
export async function migrate(db: Db, migrations: Migration[]): Promise<string[]> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(4242001)");
    const done = new Set((await q.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const m of migrations) {
      if (done.has(m.name)) continue;
      for (const stmt of splitSql(m.sql)) await q.query(stmt);
      await q.query("INSERT INTO schema_migrations (name) VALUES ($1)", [m.name]);
      applied.push(m.name);
    }
    return applied;
  });
}

/** Splits a migration script on top-level semicolons, respecting $$-quoted function bodies and quotes. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inDollar = false;
  let inQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (!inQuote && sql.startsWith("$$", i)) {
      inDollar = !inDollar;
      buf += "$$";
      i++;
      continue;
    }
    if (!inDollar && ch === "'") inQuote = !inQuote;
    if (!inDollar && !inQuote && ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
      buf += "\n";
      continue;
    }
    if (ch === ";" && !inDollar && !inQuote) {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}
