import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from "jose";
import { unauthenticated } from "./errors.ts";
import type { Principal, Role } from "./principals.ts";

export const API_AUDIENCE = "insurance-api";
const ROLES: Role[] = ["client", "agent", "admin"];

export interface VerifierOptions {
  issuer: string;
  audience?: string;
  /** Remote JWKS (production) or an in-memory key set (tests). */
  jwksUrl?: string;
  jwks?: JSONWebKeySet;
}

export interface TokenVerifier {
  verify(token: string): Promise<Principal>;
}

/**
 * Verifies RS256 access tokens issued by identity-access: signature (JWKS, cached and rotated by kid), issuer,
 * audience, expiry (30 s clock tolerance) and the presence of a known role claim.
 */
export function createTokenVerifier(opts: VerifierOptions): TokenVerifier {
  let keys: JWTVerifyGetKey;
  if (opts.jwks) keys = createLocalJWKSet(opts.jwks);
  else if (opts.jwksUrl) keys = createRemoteJWKSet(new URL(opts.jwksUrl), { cooldownDuration: 30_000 });
  else throw new Error("TokenVerifier requires jwksUrl or jwks");

  return {
    async verify(token: string): Promise<Principal> {
      try {
        const { payload } = await jwtVerify(token, keys, {
          issuer: opts.issuer,
          audience: opts.audience ?? API_AUDIENCE,
          algorithms: ["RS256"],
          clockTolerance: 30,
          requiredClaims: ["sub", "exp", "iat"],
        });
        const role = payload.role as Role;
        if (!ROLES.includes(role) || typeof payload.sub !== "string") throw new Error("bad claims");
        const principal: Principal = { userId: payload.sub, role };
        if (typeof payload.email === "string") principal.email = payload.email;
        return principal;
      } catch {
        throw unauthenticated("Invalid or expired access token");
      }
    },
  };
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, value] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && value ? value : undefined;
}
