import { describe, expect, it } from "vitest";
import { hashPassword, passwordProblems, verifyPassword } from "../src/domain/passwords.ts";

describe("password policy and hashing", () => {
  it("[AC-AUTH-05] enforces minimum length and character classes", () => {
    expect(passwordProblems("short1")).toContain("must be at least 12 characters");
    expect(passwordProblems("alllettersonly")).toContain("must contain letters and digits");
    expect(passwordProblems("Correct-Horse-9")).toEqual([]);
  });

  it("[AC-AUTH-05] stores scrypt hashes with per-password salt and verifies correctly", async () => {
    const a = await hashPassword("Correct-Horse-9", 1024);
    const b = await hashPassword("Correct-Horse-9", 1024);
    expect(a).toMatch(/^scrypt\$1024\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword("Correct-Horse-9", a)).toBe(true);
    expect(await verifyPassword("Correct-Horse-8", a)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });
});
