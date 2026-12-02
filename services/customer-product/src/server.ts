import { env, envInt, runService } from "@insurance/platform";
import { buildCustomerProductService } from "./app.ts";
import { seedProducts } from "./seed.ts";

process.env.SERVICE_NAME ??= "customer-product";

await runService(async (deps) => {
  const rt = await buildCustomerProductService(deps);
  if (env("SEED_ON_START", "false") === "true") {
    await rt.migrate();
    deps.logger.info({ created: await seedProducts(deps.db) }, "seed products ensured");
  }
  return rt;
}, envInt("PORT", 3002));
