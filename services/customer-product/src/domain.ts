import { randomUUID } from "node:crypto";
import { enqueueEvent, unprocessable, type Actor, type FieldError, type Queryable, type Row } from "@insurance/platform";

// ---------------------------------------------------------------- customers

export interface Address {
  line1: string;
  line2?: string;
  city: string;
  postalCode: string;
  country: string;
}

export const toCustomer = (r: Row) => ({
  id: r.id,
  email: r.email,
  fullName: r.full_name,
  dateOfBirth: r.date_of_birth,
  phone: r.phone,
  address: r.address,
  profileComplete: Boolean(r.date_of_birth && r.phone && r.address),
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function publishCustomerUpdated(q: Queryable, r: Row, ctx: { actor: Actor; correlationId: string }) {
  const c = toCustomer(r);
  await enqueueEvent(q, "customer-product", {
    eventType: "CustomerUpdated",
    aggregateType: "Customer",
    aggregateId: c.id,
    aggregateVersion: c.version,
    actor: ctx.actor,
    correlationId: ctx.correlationId,
    // dateOfBirth and city feed the claims review projection (AC-AI-09); the full address and phone stay here.
    payload: {
      customerId: c.id,
      fullName: c.fullName,
      email: c.email,
      phone: c.phone,
      profileComplete: c.profileComplete,
      dateOfBirth: c.dateOfBirth ?? null,
      city: (c.address as Address | null)?.city ?? null,
    },
  });
}

// ---------------------------------------------------------------- products

export interface Coverage {
  id: string;
  code: string;
  name: string;
  description: string | null;
  required: boolean;
  premium: number;
}

export interface Clause {
  /** Stable clause number, e.g. "C1", "E2", "G1". Cited by the claims assistant. */
  ref: string;
  kind: "coverage" | "exclusion" | "condition";
  /** The coverage this clause belongs to, or null when it applies to the whole policy. */
  coverageCode: string | null;
  title: string;
  text: string;
}

export interface ProductInput {
  code: string;
  name: string;
  description: string | null;
  status?: "draft" | "active" | "retired";
  bounds: { minSumInsured: number; maxSumInsured: number; minAge: number; maxAge: number; allowedTermMonths: number[] };
  coverages: Omit<Coverage, "id">[] | Coverage[];
  /** Policy wording (AC-PRD-02). Omitted on update means "keep the current wording". */
  clauses?: Clause[];
  pricing: {
    baseRatePerThousand: number;
    ageBands: { minAge: number; maxAge: number; factor: number }[];
    termFactors: Record<string, number>;
    riskFactors: Record<string, Record<string, number>>;
  };
}

/** Domain invariants that JSON Schema cannot express (AC-PRD-01). */
export function productProblems(p: ProductInput): FieldError[] {
  const errs: FieldError[] = [];
  const b = p.bounds;
  if (b.minSumInsured > b.maxSumInsured) errs.push({ path: "/bounds", message: "minSumInsured must be <= maxSumInsured" });
  if (b.minAge > b.maxAge) errs.push({ path: "/bounds", message: "minAge must be <= maxAge" });
  for (const t of b.allowedTermMonths) {
    if (!p.pricing.termFactors[String(t)]) errs.push({ path: "/pricing/termFactors", message: `missing factor for term ${t}` });
  }
  const bands = [...p.pricing.ageBands].sort((x, y) => x.minAge - y.minAge);
  let next = b.minAge;
  for (const band of bands) {
    if (band.minAge > band.maxAge || band.minAge !== next) {
      errs.push({ path: "/pricing/ageBands", message: "age bands must cover minAge..maxAge without gaps or overlaps" });
      break;
    }
    next = band.maxAge + 1;
  }
  if (bands.length && next !== b.maxAge + 1 && !errs.some((e) => e.path === "/pricing/ageBands")) {
    errs.push({ path: "/pricing/ageBands", message: "age bands must cover minAge..maxAge without gaps or overlaps" });
  }
  const codes = p.coverages.map((c) => c.code);
  if (new Set(codes).size !== codes.length) errs.push({ path: "/coverages", message: "coverage codes must be unique" });
  const refs = (p.clauses ?? []).map((c) => c.ref);
  if (new Set(refs).size !== refs.length) errs.push({ path: "/clauses", message: "clause refs must be unique" });
  for (const c of p.clauses ?? []) {
    if (c.coverageCode !== null && !codes.includes(c.coverageCode)) errs.push({ path: "/clauses", message: `clause ${c.ref} refers to unknown coverage ${c.coverageCode}` });
  }
  return errs;
}

export function assertProduct(p: ProductInput) {
  const errs = productProblems(p);
  if (errs.length) throw unprocessable("Product is invalid", errs);
}

export const withCoverageIds = (cs: ProductInput["coverages"]): Coverage[] =>
  cs.map((c) => ({ id: "id" in c && c.id ? c.id : randomUUID(), code: c.code, name: c.name, description: c.description ?? null, required: c.required, premium: c.premium }));

const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

export const toProduct = (r: Row) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  description: r.description,
  status: r.status,
  currency: r.currency,
  version: r.version,
  bounds: json(r.bounds),
  coverages: json(r.coverages),
  clauses: json(r.clauses ?? "[]") as Clause[],
  pricing: json(r.pricing),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function publishProductUpdated(q: Queryable, r: Row, ctx: { actor: Actor; correlationId: string }) {
  const p = toProduct(r);
  await enqueueEvent(q, "customer-product", {
    eventType: "ProductUpdated",
    aggregateType: "Product",
    aggregateId: p.id,
    aggregateVersion: p.version,
    actor: ctx.actor,
    correlationId: ctx.correlationId,
    payload: {
      productId: p.id,
      code: p.code,
      name: p.name,
      description: p.description,
      status: p.status,
      version: p.version,
      currency: p.currency,
      bounds: p.bounds,
      coverages: p.coverages,
      clauses: p.clauses,
      pricing: p.pricing,
    },
  });
}

export async function insertProduct(q: Queryable, id: string, p: ProductInput): Promise<Row> {
  const { rows } = await q.query(
    `INSERT INTO products (id, code, name, description, status, bounds, coverages, pricing, clauses)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [id, p.code, p.name, p.description, p.status ?? "draft", JSON.stringify(p.bounds), JSON.stringify(withCoverageIds(p.coverages)), JSON.stringify(p.pricing), JSON.stringify(p.clauses ?? [])],
  );
  return rows[0]!;
}
