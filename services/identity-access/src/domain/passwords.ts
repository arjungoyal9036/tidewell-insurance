import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))));

const KEYLEN = 64;

export const PASSWORD_POLICY = { minLength: 12, maxLength: 128 };

/** AC-AUTH-05: at least 12 chars with letters and digits; rejects whitespace-only and trivially repeated input. */
export function passwordProblems(pw: string): string[] {
  const out: string[] = [];
  if (pw.length < PASSWORD_POLICY.minLength) out.push(`must be at least ${PASSWORD_POLICY.minLength} characters`);
  if (pw.length > PASSWORD_POLICY.maxLength) out.push(`must be at most ${PASSWORD_POLICY.maxLength} characters`);
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) out.push("must contain letters and digits");
  if (/^(.)\1+$/.test(pw)) out.push("must not be a single repeated character");
  return out;
}

/** Format: scrypt$N$r$p$saltB64$hashB64 */
export async function hashPassword(pw: string, N = 32768): Promise<string> {
  const salt = randomBytes(16);
  const r = 8;
  const p = 1;
  const key = await scrypt(pw.normalize("NFKC"), salt, KEYLEN, { N, r, p, maxmem: 256 * N * r });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const N = Number(n);
  const R = Number(r);
  const expected = Buffer.from(hash, "base64");
  const key = await scrypt(pw.normalize("NFKC"), Buffer.from(salt, "base64"), expected.length, {
    N,
    r: R,
    p: Number(p),
    maxmem: 256 * N * R,
  });
  return timingSafeEqual(key, expected);
}

let dummy: Promise<string> | undefined;
/** Burns comparable CPU for unknown accounts so response time does not reveal which emails exist. */
export async function fakeVerify(N: number): Promise<void> {
  dummy ??= hashPassword("dummy-password-for-timing-1", N);
  await verifyPassword("not-the-password-1", await dummy);
}
