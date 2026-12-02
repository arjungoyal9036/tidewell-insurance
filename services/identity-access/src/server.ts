import { env, envInt, runService } from "@insurance/platform";
import { buildIdentityService } from "./app.ts";
import { loadConfig } from "./config.ts";
import { seedIdentity } from "./seed.ts";

process.env.SERVICE_NAME ??= "identity-access";

await runService(async ({ db, bus, logger }) => {
  const config = loadConfig();
  const rt = await buildIdentityService({
    db,
    bus,
    logger,
    config,
    cookieSecure: env("COOKIE_SECURE", "true") === "true",
  });
  if (env("SEED_ON_START", "false") === "true") {
    const n = await seedIdentity(db, env("SEED_PASSWORD"), config.scryptN);
    logger.info({ created: n }, "seed users ensured");
  }
  // Pick up key rotations performed by other replicas.
  setInterval(() => void rt.keys.load().catch((err) => logger.error({ err }, "key reload failed")), 60_000).unref();
  return rt;
}, envInt("PORT", 3001));
