import { createHash } from "node:crypto";
import { env, envInt } from "@insurance/platform";

export interface OAuthClient {
  clientId: string;
  /** sha256 hex of the client secret (the plaintext secret is never held after startup). */
  secretHash: string;
  redirectUris: string[];
}

export interface IdentityConfig {
  issuer: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  authCodeTtlSec: number;
  maxFailedLogins: number;
  lockoutMinutes: number;
  /** 32-byte key (base64) used to encrypt signing private keys at rest. */
  keyEncryptionKey: Buffer;
  clients: OAuthClient[];
  scryptN: number;
  /** Secret for HMAC of the login form CSRF token. */
  formSecret: Buffer;
}


export const hashSecret = (s: string) => createHash("sha256").update(s).digest("hex");

export function loadConfig(): IdentityConfig {
  const kek = Buffer.from(env("KEY_ENCRYPTION_KEY"), "base64");
  if (kek.length !== 32) throw new Error("KEY_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  return {
    issuer: env("JWT_ISSUER", "http://identity-access:3001"),
    accessTokenTtlSec: envInt("ACCESS_TOKEN_TTL_SEC", 600),
    refreshTokenTtlSec: envInt("REFRESH_TOKEN_TTL_SEC", 8 * 3600),
    authCodeTtlSec: 60,
    maxFailedLogins: 5,
    lockoutMinutes: 15,
    keyEncryptionKey: kek,
    clients: [
      {
        clientId: env("OIDC_CLIENT_ID", "gateway-bff"),
        secretHash: hashSecret(env("OIDC_CLIENT_SECRET")),
        redirectUris: env("OIDC_REDIRECT_URIS", "http://localhost:8080/auth/callback").split(","),
      },
    ],
    scryptN: envInt("SCRYPT_N", 32768),
    formSecret: Buffer.from(env("LOGIN_FORM_SECRET", env("KEY_ENCRYPTION_KEY")), "utf8"),
  };
}
