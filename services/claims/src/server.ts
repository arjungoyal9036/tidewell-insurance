import { envInt, runService } from "@insurance/platform";
import { buildClaimsService } from "./app.ts";

process.env.SERVICE_NAME ??= "claims";

await runService(buildClaimsService, envInt("PORT", 3004));
