import { envInt, runService } from "@insurance/platform";
import { buildClaimsService } from "./app.ts";
import { autoApproveMaxFromEnv } from "./auto-triage.ts";

process.env.SERVICE_NAME ??= "claims";

await runService((deps) => buildClaimsService({ ...deps, autoApproveMaxPaise: autoApproveMaxFromEnv(process.env) }), envInt("PORT", 3004));
