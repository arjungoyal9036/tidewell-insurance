import { envInt, runService } from "@insurance/platform";
import { buildQuotePolicyService, expirePolicies } from "./app.ts";

process.env.SERVICE_NAME ??= "quote-policy";

await runService(async (deps) => {
  const rt = await buildQuotePolicyService(deps);
  setInterval(() => {
    expirePolicies(deps.db).catch((err) => deps.logger.error({ err }, "policy expiry job failed"));
  }, 3_600_000).unref();
  return rt;
}, envInt("PORT", 3003));
