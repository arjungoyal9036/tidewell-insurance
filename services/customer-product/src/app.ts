import { fileURLToPath } from "node:url";
import { ServiceRuntime, applyIdentityChanged, loadMigrations, type Db, type EventBus, type Logger, type TokenVerifier } from "@insurance/platform";
import { publishCustomerUpdated } from "./domain.ts";
import { registerRoutes } from "./routes.ts";

export interface Deps {
  db: Db;
  bus: EventBus;
  verifier: TokenVerifier;
  logger?: Logger;
}

export async function buildCustomerProductService(deps: Deps): Promise<ServiceRuntime> {
  const rt = new ServiceRuntime({
    service: "customer-product",
    description: "Client profiles, agent-client relationships, products, coverages and pricing rules",
    ...deps,
    migrations: loadMigrations(fileURLToPath(new URL("../migrations", import.meta.url))),
  });
  await rt.init();

  // Identity is authoritative for users and assignments; we keep a projection and own the client profile.
  rt.on("IdentityChanged", async (e, q) => {
    await applyIdentityChanged(q, e);
    if (e.payload.role !== "client") return;
    const { rows } = await q.query(
      `INSERT INTO customers (id, email, full_name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email RETURNING *, (xmax = 0) AS inserted`,
      [e.payload.userId, e.payload.email, e.payload.displayName],
    );
    if (rows[0]?.inserted) await publishCustomerUpdated(q, rows[0], { actor: e.actor, correlationId: e.correlationId });
  });

  registerRoutes(rt.app, deps.db);
  return rt;
}
