CREATE SEQUENCE invoice_number_seq;
CREATE TABLE invoices (
  id uuid PRIMARY KEY,
  invoice_number text NOT NULL UNIQUE,
  policy_id uuid NOT NULL UNIQUE, -- one initial invoice per policy (idempotent PolicyApproved handling)
  policy_number text NOT NULL,
  client_id uuid NOT NULL,
  amount bigint NOT NULL,
  currency text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'paid', 'void', 'refunded')),
  due_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_client ON invoices (client_id);

CREATE TABLE payments (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES invoices (id),
  policy_id uuid NOT NULL,
  client_id uuid NOT NULL,
  amount bigint NOT NULL,
  refunded_amount bigint NOT NULL DEFAULT 0,
  currency text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded', 'failed', 'partially_refunded', 'refunded')),
  method_masked text NOT NULL,
  provider_reference text,
  failure_code text,
  failure_message text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_client ON payments (client_id);

CREATE TABLE refunds (
  id uuid PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES payments (id),
  client_id uuid NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
