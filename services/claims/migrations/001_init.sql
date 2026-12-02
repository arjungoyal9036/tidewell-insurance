-- Claimable policies (projection of PolicyActivated / PolicyCancelled / PolicyExpired).
CREATE TABLE policies (
  id uuid PRIMARY KEY,
  policy_number text NOT NULL,
  client_id uuid NOT NULL,
  sum_insured bigint NOT NULL,
  currency text NOT NULL,
  start_date date,
  end_date date,
  status text NOT NULL,
  version int NOT NULL
);

CREATE SEQUENCE claim_number_seq;
CREATE TABLE claims (
  id uuid PRIMARY KEY,
  claim_number text NOT NULL UNIQUE,
  policy_id uuid NOT NULL REFERENCES policies (id),
  client_id uuid NOT NULL,
  type text NOT NULL,
  incident_date date NOT NULL,
  description text NOT NULL,
  amount_claimed bigint NOT NULL CHECK (amount_claimed > 0),
  approved_amount bigint,
  currency text NOT NULL,
  document_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL,
  assessor_id uuid,
  payout_reference text,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX claims_client ON claims (client_id);

CREATE TABLE claim_history (
  id bigserial PRIMARY KEY,
  claim_id uuid NOT NULL REFERENCES claims (id),
  kind text NOT NULL, -- 'status' | 'note' | 'updated' | 'assigned'
  from_status text,
  to_status text,
  text text,
  actor_id text NOT NULL,
  actor_role text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
