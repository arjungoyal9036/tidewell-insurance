CREATE TABLE notifications (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  category text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  source_event_id uuid NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user ON notifications (user_id, created_at DESC);

-- Delivery log; with EMAIL_PROVIDER=mock this is also the "mailbox" for local testing.
CREATE TABLE deliveries (
  id uuid PRIMARY KEY,
  notification_id uuid NOT NULL,
  user_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'in_app')),
  status text NOT NULL CHECK (status IN ('sent', 'failed')),
  recipient text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE preferences (
  user_id uuid PRIMARY KEY,
  prefs jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE templates (
  key text PRIMARY KEY,
  subject text NOT NULL,
  body text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO templates (key, subject, body) VALUES
  ('QuoteCreated', 'Your quote is ready', 'A new quote of {{totalPremium}} {{currency}} is ready. It expires on {{expiresAt}}.'),
  ('QuoteConverted', 'Policy application started', 'Your quote was converted into a policy application.'),
  ('PolicySubmitted', 'Policy {{policyNumber}} submitted', 'Policy {{policyNumber}} is now under underwriting review.'),
  ('PolicyApproved', 'Policy {{policyNumber}} approved', 'Policy {{policyNumber}} was approved. Pay {{premium}} {{currency}} to activate it.'),
  ('PolicyRejected', 'Policy {{policyNumber}} declined', 'Policy {{policyNumber}} was declined: {{reason}}'),
  ('PolicyActivated', 'Policy {{policyNumber}} is active', 'Your {{productName}} policy is active from {{startDate}} to {{endDate}}.'),
  ('PolicyCancelled', 'Policy {{policyNumber}} cancelled', 'Policy {{policyNumber}} was cancelled: {{reason}}'),
  ('PolicyExpired', 'Policy {{policyNumber}} expired', 'Policy {{policyNumber}} has expired.'),
  ('PolicyActivationFailed', 'Payment could not be applied', 'Your payment could not activate the policy ({{reason}}) and will be refunded.'),
  ('ClaimSubmitted', 'Claim {{claimNumber}} received', 'We received claim {{claimNumber}} for {{amountClaimed}} {{currency}}.'),
  ('ClaimStatusChanged', 'Claim {{claimNumber}} update', 'Claim {{claimNumber}} moved from {{from}} to {{to}}.'),
  ('ClaimPaid', 'Claim {{claimNumber}} paid', 'Claim {{claimNumber}} was paid: {{paidAmount}} {{currency}} (ref {{payoutReference}}).'),
  ('PaymentSucceeded', 'Payment received', 'We received your payment of {{amount}} {{currency}}.'),
  ('PaymentFailed', 'Payment failed', 'Your payment of {{amount}} {{currency}} failed: {{failureMessage}}'),
  ('RefundCompleted', 'Refund issued', 'A refund of {{amount}} {{currency}} was issued: {{reason}}');

CREATE TABLE settings (
  id int PRIMARY KEY CHECK (id = 1),
  email_enabled boolean NOT NULL,
  from_address text NOT NULL
);
INSERT INTO settings VALUES (1, true, 'no-reply@insurance.local');

CREATE TABLE documents (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('policy_document', 'claim_evidence')),
  client_id uuid NOT NULL,
  policy_id uuid,
  filename text NOT NULL,
  content_type text NOT NULL,
  size_bytes int NOT NULL,
  sha256 text NOT NULL,
  content bytea NOT NULL,
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_client ON documents (client_id);
CREATE UNIQUE INDEX documents_one_per_policy ON documents (policy_id) WHERE kind = 'policy_document';
