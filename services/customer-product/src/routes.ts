import type { FastifyInstance } from "fastify";
import {
  authorizeClientAccess,
  clientScope,
  conflict,
  ctx,
  listQuerySchema,
  notFound,
  pageQuery,
  pageSchema,
  parseList,
  requireRole,
  unprocessable,
  Where,
  writeAudit,
  type Db,
} from "@insurance/platform";
import { randomUUID } from "node:crypto";
import { assertProduct, insertProduct, publishCustomerUpdated, publishProductUpdated, toCustomer, toProduct, withCoverageIds, type ProductInput } from "./domain.ts";

const idParam = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };
const str = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
const money = { type: "integer", minimum: 0 };

const addressSchema = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["line1", "city", "postalCode", "country"],
  properties: { line1: str(200), line2: { type: "string", maxLength: 200 }, city: str(100), postalCode: str(20), country: { type: "string", pattern: "^[A-Z]{2}$" } },
};

const productBody = {
  type: "object",
  additionalProperties: false,
  required: ["code", "name", "bounds", "coverages", "pricing"],
  properties: {
    code: { type: "string", pattern: "^[A-Z0-9_]{2,40}$" },
    name: str(120),
    description: { type: ["string", "null"], maxLength: 2000 },
    status: { enum: ["draft", "active", "retired"] },
    bounds: {
      type: "object",
      additionalProperties: false,
      required: ["minSumInsured", "maxSumInsured", "minAge", "maxAge", "allowedTermMonths"],
      properties: {
        minSumInsured: money,
        maxSumInsured: money,
        minAge: { type: "integer", minimum: 0, maximum: 120 },
        maxAge: { type: "integer", minimum: 0, maximum: 120 },
        allowedTermMonths: { type: "array", minItems: 1, items: { type: "integer", minimum: 1, maximum: 120 } },
      },
    },
    coverages: {
      type: "array",
      minItems: 1,
      maxItems: 30,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["code", "name", "required", "premium"],
        properties: { id: { type: "string", format: "uuid" }, code: str(40), name: str(120), description: { type: ["string", "null"], maxLength: 1000 }, required: { type: "boolean" }, premium: money },
      },
    },
    // Policy wording (AC-PRD-02); mirrors contracts/events/v1/ProductUpdated.schema.json#/properties/clauses.
    clauses: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["ref", "kind", "coverageCode", "title", "text"],
        properties: {
          ref: { type: "string", pattern: "^[A-Z0-9][A-Z0-9.]{0,11}$" },
          kind: { enum: ["coverage", "exclusion", "condition"] },
          coverageCode: { type: ["string", "null"], minLength: 1, maxLength: 40 },
          title: str(120),
          text: str(2000),
        },
      },
    },
    pricing: {
      type: "object",
      additionalProperties: false,
      required: ["baseRatePerThousand", "ageBands", "termFactors", "riskFactors"],
      properties: {
        baseRatePerThousand: { type: "number", exclusiveMinimum: 0 },
        ageBands: {
          type: "array",
          minItems: 1,
          items: { type: "object", additionalProperties: false, required: ["minAge", "maxAge", "factor"], properties: { minAge: { type: "integer" }, maxAge: { type: "integer" }, factor: { type: "number", exclusiveMinimum: 0 } } },
        },
        termFactors: { type: "object", additionalProperties: { type: "number", exclusiveMinimum: 0 } },
        riskFactors: { type: "object", additionalProperties: { type: "object", additionalProperties: { type: "number", exclusiveMinimum: 0 } } },
      },
    },
  },
};

export function registerRoutes(app: FastifyInstance, db: Db): void {
  // ------------------------------------------------------------ customers
  app.get(
    "/v1/customers",
    { schema: { tags: ["customers"], querystring: listQuerySchema({ q: { type: "string", maxLength: 100 } }), response: { 200: pageSchema({ type: "object", additionalProperties: true }) } } },
    async (req) => {
      const { principal } = ctx(req);
      const qs = req.query as Record<string, string | number | undefined>;
      const where = new Where()
        .addRaw((p) => clientScope(principal, "id", p))
        .add("(full_name ILIKE ? OR email ILIKE ?)", ...(qs.q ? [`%${qs.q}%`, `%${qs.q}%`] : [undefined]));
      return pageQuery(db, { from: "customers", where, list: parseList(qs, { fullName: "full_name", createdAt: "created_at" }, "fullName:asc"), map: toCustomer });
    },
  );

  app.get("/v1/customers/:id", { schema: { tags: ["customers"], params: idParam } }, async (req) => {
    const { principal } = ctx(req);
    const { id } = req.params as { id: string };
    await authorizeClientAccess(db, principal, id, "Customer");
    const { rows } = await db.query("SELECT * FROM customers WHERE id = $1", [id]);
    if (!rows[0]) throw notFound("Customer");
    return toCustomer(rows[0]);
  });

  app.put(
    "/v1/customers/:id",
    {
      schema: {
        tags: ["customers"],
        params: idParam,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["fullName"],
          properties: {
            fullName: str(240),
            dateOfBirth: { type: ["string", "null"], format: "date" },
            phone: { type: ["string", "null"], pattern: "^\\+?[0-9 ()-]{7,20}$" },
            address: addressSchema,
          },
        },
      },
    },
    async (req) => {
      const c = ctx(req);
      const { id } = req.params as { id: string };
      const b = req.body as { fullName: string; dateOfBirth?: string | null; phone?: string | null; address?: object | null };
      await authorizeClientAccess(db, c.principal, id, "Customer");
      if (b.dateOfBirth) {
        const age = (Date.now() - Date.parse(b.dateOfBirth)) / (365.25 * 24 * 3600 * 1000);
        if (age < 18 || age > 100) throw unprocessable("Customer must be between 18 and 100 years old", [{ path: "/dateOfBirth", message: "out of range" }]);
      }
      return db.tx(async (q) => {
        const { rows } = await q.query(
          `UPDATE customers SET full_name=$2, date_of_birth=$3, phone=$4, address=$5, version=version+1, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [id, b.fullName, b.dateOfBirth ?? null, b.phone ?? null, b.address ? JSON.stringify(b.address) : null],
        );
        if (!rows[0]) throw notFound("Customer");
        await publishCustomerUpdated(q, rows[0], c);
        if (c.principal.role !== "client") {
          await writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action: "customer.update", resourceType: "Customer", resourceId: id, outcome: "success", correlationId: c.correlationId, operationId: c.operationId });
        }
        return { ...toCustomer(rows[0]), operationId: c.operationId };
      });
    },
  );

  // ------------------------------------------------------------ products
  app.get(
    "/v1/products",
    { schema: { tags: ["products"], querystring: listQuerySchema({ status: { enum: ["draft", "active", "retired"] }, q: { type: "string", maxLength: 100 } }) } },
    async (req) => {
      const { principal } = ctx(req);
      const qs = req.query as Record<string, string | number | undefined>;
      // Non-admins only ever see active products (AC-PRD-01).
      const status = principal.role === "admin" ? qs.status : "active";
      const where = new Where().add("status = ?", status).add("name ILIKE ?", qs.q ? `%${qs.q}%` : undefined);
      return pageQuery(db, { from: "products", where, list: parseList(qs, { name: "name", createdAt: "created_at" }, "name:asc"), map: toProduct });
    },
  );

  // Public catalog for the marketing site: active products only, no customer data.
  app.get("/v1/public/products", { config: { public: true }, schema: { tags: ["products"], summary: "Active products (public)", security: [] } }, async (_req, reply) => {
    reply.header("cache-control", "public, max-age=60");
    const { rows } = await db.query("SELECT * FROM products WHERE status = 'active' ORDER BY name");
    return { items: rows.map(toProduct) };
  });

  app.get("/v1/products/:id", { schema: { tags: ["products"], params: idParam } }, async (req) => {
    const { principal } = ctx(req);
    const { rows } = await db.query("SELECT * FROM products WHERE id = $1", [(req.params as { id: string }).id]);
    if (!rows[0] || (principal.role !== "admin" && rows[0].status !== "active")) throw notFound("Product");
    return toProduct(rows[0]);
  });

  async function saveProduct(req: Parameters<typeof ctx>[0], action: string, run: (q: Parameters<Parameters<Db["tx"]>[0]>[0]) => Promise<Record<string, unknown>>) {
    const c = ctx(req);
    try {
      return await db.tx(async (q) => {
        const row = await run(q);
        await publishProductUpdated(q, row, c);
        await writeAudit(q, { actorId: c.actor.id, actorRole: c.actor.role, action, resourceType: "Product", resourceId: String(row.id), outcome: "success", correlationId: c.correlationId, operationId: c.operationId, details: { version: row.version } });
        return { ...toProduct(row), operationId: c.operationId };
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw conflict("A product with this code already exists");
      throw err;
    }
  }

  app.post("/v1/products", { schema: { tags: ["products"], body: productBody } }, async (req, reply) => {
    requireRole(req, "admin");
    const body = req.body as ProductInput;
    assertProduct(body);
    reply.status(201);
    return saveProduct(req, "product.create", (q) => insertProduct(q, randomUUID(), body));
  });

  app.put("/v1/products/:id", { schema: { tags: ["products"], params: idParam, body: productBody } }, async (req) => {
    requireRole(req, "admin");
    const body = req.body as ProductInput;
    assertProduct(body);
    return saveProduct(req, "product.update", async (q) => {
      const { rows } = await q.query(
        `UPDATE products SET code=$2, name=$3, description=$4, status=COALESCE($5, status), bounds=$6, coverages=$7, pricing=$8,
           clauses=COALESCE($9, clauses), version=version+1, updated_at=now() WHERE id=$1 RETURNING *`,
        [(req.params as { id: string }).id, body.code, body.name, body.description ?? null, body.status ?? null, JSON.stringify(body.bounds), JSON.stringify(withCoverageIds(body.coverages)), JSON.stringify(body.pricing), body.clauses ? JSON.stringify(body.clauses) : null],
      );
      if (!rows[0]) throw notFound("Product");
      return rows[0];
    });
  });

  app.patch(
    "/v1/products/:id/status",
    { schema: { tags: ["products"], params: idParam, body: { type: "object", additionalProperties: false, required: ["status"], properties: { status: { enum: ["draft", "active", "retired"] } } } } },
    async (req) => {
      requireRole(req, "admin");
      return saveProduct(req, "product.status.change", async (q) => {
        const { rows } = await q.query("UPDATE products SET status=$2, version=version+1, updated_at=now() WHERE id=$1 RETURNING *", [
          (req.params as { id: string }).id,
          (req.body as { status: string }).status,
        ]);
        if (!rows[0]) throw notFound("Product");
        return rows[0];
      });
    },
  );
}
