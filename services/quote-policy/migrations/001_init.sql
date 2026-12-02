-- Product catalog projection (from ProductUpdated). Every pricing version is kept so quotes stay recomputable.
CREATE TABLE product_versions (
  product_id uuid NOT NULL,
  version int NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (product_id, version)
);
CREATE TABLE products (
  id uuid PRIMARY KEY,
  version int NOT NULL,
  snapshot jsonb NOT NULL
);

CREATE TABLE quotes (
  id uuid PRIMARY KEY,
  client_id uuid NOT NULL,
  product_id uuid NOT NULL,
  product_name text NOT NULL,
  pricing_version int NOT NULL,
  inputs jsonb NOT NULL,
  breakdown jsonb NOT NULL,
  total_premium bigint NOT NULL,
  currency text NOT NULL,
  calculation_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'converted')),
  policy_id uuid,
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quotes_client ON quotes (client_id);

CREATE SEQUENCE policy_number_seq;
CREATE TABLE policies (
  id uuid PRIMARY KEY,
  policy_number text NOT NULL UNIQUE,
  quote_id uuid NOT NULL UNIQUE REFERENCES quotes (id),
  client_id uuid NOT NULL,
  product_id uuid NOT NULL,
  product_name text NOT NULL,
  coverages jsonb NOT NULL,
  sum_insured bigint NOT NULL,
  premium bigint NOT NULL,
  currency text NOT NULL,
  term_months int NOT NULL,
  status text NOT NULL,
  underwriting jsonb,
  start_date date,
  end_date date,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX policies_client ON policies (client_id);

CREATE TABLE policy_history (
  id bigserial PRIMARY KEY,
  policy_id uuid NOT NULL REFERENCES policies (id),
  from_status text,
  to_status text NOT NULL,
  actor_id text NOT NULL,
  reason text,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE underwriting_rules (
  id int PRIMARY KEY CHECK (id = 1),
  rules jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO underwriting_rules (id, rules) VALUES
  (1, '{"maxAutoApproveSumInsured": 50000000, "maxAutoApproveAge": 60, "referRiskFactors": {"floodZone": ["yes"], "smoker": ["yes"]}}');
