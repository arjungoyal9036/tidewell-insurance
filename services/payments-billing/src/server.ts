import { envInt, runService } from "@insurance/platform";
import { buildPaymentsService } from "./app.ts";
import { providerFromEnv } from "./provider.ts";

process.env.SERVICE_NAME ??= "payments-billing";

await runService((deps) => buildPaymentsService({ ...deps, provider: providerFromEnv() }), envInt("PORT", 3005));
