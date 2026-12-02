import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, importJWK, SignJWT, type JSONWebKeySet, type JWK, type CryptoKey } from "jose";
import type { Db } from "@insurance/platform";

function encrypt(kek: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", kek, iv);
  const body = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}

function decrypt(kek: Buffer, payload: string): string {
  const [iv, tag, body] = payload.split(".").map((s) => Buffer.from(s, "base64"));
  const d = createDecipheriv("aes-256-gcm", kek, iv!);
  d.setAuthTag(tag!);
  return Buffer.concat([d.update(body!), d.final()]).toString("utf8");
}

/**
 * RS256 signing keys with rotation: the newest non-retired key signs; all keys created within the verification
 * window stay published in JWKS so tokens signed before a rotation remain verifiable until they expire.
 */
export class KeyStore {
  private current: { kid: string; key: CryptoKey } | undefined;
  private readonly db: Db;
  private readonly kek: Buffer;

  constructor(db: Db, kek: Buffer) {
    this.db = db;
    this.kek = kek;
  }

  async ensureKey(): Promise<void> {
    const { rows } = await this.db.query("SELECT kid FROM signing_keys WHERE retired_at IS NULL LIMIT 1");
    if (!rows.length) await this.rotate();
    await this.load();
  }

  /** Creates a new active key and retires the previous one (still published for verification). */
  async rotate(): Promise<string> {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    const kid = randomUUID();
    const pub = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
    const priv = { ...(await exportJWK(privateKey)), kid, alg: "RS256" };
    await this.db.tx(async (q) => {
      await q.query("UPDATE signing_keys SET retired_at = now() WHERE retired_at IS NULL");
      await q.query("INSERT INTO signing_keys (kid, public_jwk, private_jwk_enc) VALUES ($1, $2, $3)", [
        kid,
        JSON.stringify(pub),
        encrypt(this.kek, JSON.stringify(priv)),
      ]);
    });
    await this.load();
    return kid;
  }

  /**
   * Loads the active private key into memory. Must run outside request transactions: signing happens inside
   * them and must not touch the database (PGlite has a single connection; pg would waste a pooled one).
   */
  async load(): Promise<void> {
    const { rows } = await this.db.query(
      "SELECT kid, private_jwk_enc FROM signing_keys WHERE retired_at IS NULL ORDER BY created_at DESC LIMIT 1",
    );
    if (!rows[0]) throw new Error("no active signing key");
    const jwk = JSON.parse(decrypt(this.kek, rows[0].private_jwk_enc)) as JWK;
    this.current = { kid: rows[0].kid, key: (await importJWK(jwk, "RS256")) as CryptoKey };
  }

  private async signingKey(): Promise<{ kid: string; key: CryptoKey }> {
    if (!this.current) throw new Error("signing key not loaded; call ensureKey() at startup");
    return this.current;
  }

  async sign(claims: Record<string, unknown>, opts: { subject: string; audience: string; issuer: string; ttlSec: number }) {
    const { kid, key } = await this.signingKey();
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
      .setSubject(opts.subject)
      .setIssuer(opts.issuer)
      .setAudience(opts.audience)
      .setIssuedAt()
      .setJti(randomUUID())
      .setExpirationTime(`${opts.ttlSec}s`)
      .sign(key);
  }

  /** Public keys only: active key plus keys retired within the last 24 h. */
  async jwks(): Promise<JSONWebKeySet> {
    const { rows } = await this.db.query(
      `SELECT public_jwk FROM signing_keys WHERE retired_at IS NULL OR retired_at > now() - interval '24 hours'
       ORDER BY created_at DESC`,
    );
    return { keys: rows.map((r) => (typeof r.public_jwk === "string" ? JSON.parse(r.public_jwk) : r.public_jwk)) };
  }
}
