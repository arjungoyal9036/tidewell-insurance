import { SEED_USERS, type Db } from "@insurance/platform";
import { hashPassword } from "./domain/passwords.ts";
import { insertUser, publishIdentityChanged } from "./domain/users.ts";

/**
 * Idempotent local/test seed (Harness). Users are created through the same code path as production so that
 * IdentityChanged events reach every other service's projections via the outbox.
 */
export async function seedIdentity(db: Db, password: string, scryptN: number): Promise<number> {
  const hash = await hashPassword(password, scryptN);
  const ctx = { actor: { id: "system", role: "system" as const }, correlationId: "seed" };
  let created = 0;
  // Agents and admin first so client assignments can reference them.
  const ordered = Object.values(SEED_USERS).sort((a, b) => (a.role === "client" ? 1 : 0) - (b.role === "client" ? 1 : 0));
  for (const u of ordered) {
    await db.tx(async (q) => {
      const exists = await q.query("SELECT 1 FROM users WHERE id = $1", [u.id]);
      if (exists.rows.length) return;
      const agentId = "agent" in u ? SEED_USERS[u.agent].id : null;
      const row = await insertUser(q, { id: u.id, email: u.email, displayName: u.displayName, role: u.role, passwordHash: hash, assignedAgentId: agentId });
      await publishIdentityChanged(q, row, "created", ctx);
      created++;
    });
  }
  return created;
}
