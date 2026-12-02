import { createLogger, createTokenVerifier, env, envInt } from "@insurance/platform";
import { buildGateway } from "./app.ts";

const sessionKey = Buffer.from(env("SESSION_KEY"), "base64");
if (sessionKey.length !== 32) throw new Error("SESSION_KEY must be 32 bytes, base64-encoded");

const logger = createLogger("gateway");
const app = await buildGateway(
  {
    upstreams: {
      identity: env("IDENTITY_URL", "http://identity-access:3001"),
      customers: env("CUSTOMER_URL", "http://customer-product:3002"),
      policies: env("POLICY_URL", "http://quote-policy:3003"),
      claims: env("CLAIMS_URL", "http://claims:3004"),
      payments: env("PAYMENTS_URL", "http://payments-billing:3005"),
      notifications: env("NOTIFICATIONS_URL", "http://notification-document:3006"),
    },
    publicUrl: env("PUBLIC_URL", "http://localhost:8080"),
    clientId: env("OIDC_CLIENT_ID", "gateway-bff"),
    clientSecret: env("OIDC_CLIENT_SECRET"),
    sessionKey,
    cookieSecure: env("COOKIE_SECURE", "true") === "true",
    corsOrigins: env("CORS_ORIGINS", "").split(",").filter(Boolean),
    rateLimitPerMinute: envInt("RATE_LIMIT_PER_MINUTE", 300),
  },
  {
    logger,
    verifier: createTokenVerifier({
      issuer: env("JWT_ISSUER", "http://identity-access:3001"),
      jwksUrl: env("JWKS_URL", "http://identity-access:3001/.well-known/jwks.json"),
    }),
  },
);

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => void app.close().then(() => process.exit(0)));
await app.listen({ port: envInt("PORT", 8080), host: "0.0.0.0" });
