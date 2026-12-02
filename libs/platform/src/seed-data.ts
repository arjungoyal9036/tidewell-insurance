/**
 * Deterministic local/test seed identities shared by all services (Harness, docs/runbook.md).
 * Passwords are NOT here: they come from SEED_PASSWORD (generated into the untracked .env by the harness).
 *
 * Cross-account scenario: agent Alex is assigned Casey and Chris; agent Avery is assigned Cameron.
 * Alex must never see Cameron's data, and Casey must never see Chris's data.
 */
export const SEED_USERS = {
  admin: { id: "00000000-0000-4000-8000-000000000001", email: "admin@insurance.local", displayName: "Ada Admin", role: "admin" },
  agentAlex: { id: "00000000-0000-4000-8000-000000000011", email: "alex.agent@insurance.local", displayName: "Alex Agent", role: "agent" },
  agentAvery: { id: "00000000-0000-4000-8000-000000000012", email: "avery.agent@insurance.local", displayName: "Avery Agent", role: "agent" },
  clientCasey: { id: "00000000-0000-4000-8000-000000000101", email: "casey.client@insurance.local", displayName: "Casey Client", role: "client", agent: "agentAlex" },
  clientChris: { id: "00000000-0000-4000-8000-000000000102", email: "chris.client@insurance.local", displayName: "Chris Client", role: "client", agent: "agentAlex" },
  clientCameron: { id: "00000000-0000-4000-8000-000000000103", email: "cameron.client@insurance.local", displayName: "Cameron Client", role: "client", agent: "agentAvery" },
} as const;

export const SEED_PRODUCTS = {
  home: "00000000-0000-4000-9000-000000000001",
  auto: "00000000-0000-4000-9000-000000000002",
  life: "00000000-0000-4000-9000-000000000003",
} as const;
