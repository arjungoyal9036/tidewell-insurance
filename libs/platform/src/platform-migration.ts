import type { Migration } from "./db.ts";

/**
 * Tables every service gets: transactional outbox, idempotent inbox, identity projection (ownership + account
 * status), append-only audit log, and idempotency records. Applied before the service's own migrations.
 */
export const platformMigrations: Migration[] = [
  {
    name: "000_platform.sql",
    sql: `
CREATE TABLE IF NOT EXISTS outbox (
  event_id uuid PRIMARY KEY,
  event_type text NOT NULL,
  envelope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  published_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  last_error text
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (created_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE IF NOT EXISTS principals (
  user_id uuid PRIMARY KEY,
  email text NOT NULL,
  display_name text NOT NULL,
  role text NOT NULL,
  status text NOT NULL,
  assigned_agent_id uuid,
  version int NOT NULL
);
CREATE INDEX IF NOT EXISTS principals_agent ON principals (assigned_agent_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id text NOT NULL,
  actor_role text NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text,
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  correlation_id text NOT NULL,
  operation_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_time ON audit_log (occurred_at DESC);

CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_no_mutation ON audit_log;
CREATE TRIGGER audit_log_no_mutation BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor_id text NOT NULL,
  idem_key text NOT NULL,
  scope text NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status int,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, scope, idem_key)
);
`,
  },
  {
    // Events written in one transaction can share a created_at timestamp, and a random event_id is no tie-breaker.
    // A sequence keeps the relay publishing in exact insertion order (e.g. ClaimStatusChanged before ClaimPaid).
    name: "000_platform_outbox_seq.sql",
    sql: `
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS seq bigserial;
DROP INDEX IF EXISTS outbox_unpublished;
CREATE INDEX IF NOT EXISTS outbox_unpublished_seq ON outbox (seq) WHERE published_at IS NULL;
`,
  },
];
