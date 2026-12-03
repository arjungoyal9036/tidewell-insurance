-- AC-AI-09: what the claim review knows about the claimant and their documents (projections of other services' events).
CREATE TABLE client_profiles (
  client_id uuid PRIMARY KEY,
  full_name text,
  date_of_birth date,
  city text,
  profile_complete boolean NOT NULL DEFAULT false,
  version int NOT NULL
);

CREATE TABLE document_findings (
  document_id uuid PRIMARY KEY,
  client_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('analysed', 'unreadable', 'not_analysed')),
  reason text,
  analysis jsonb,
  source text,
  model text,
  analysed_at timestamptz NOT NULL
);
CREATE INDEX document_findings_client ON document_findings (client_id);

-- AC-CLM-05: claims waiting for automatic triage, and what the last attempt concluded.
CREATE TABLE claim_auto_triage (
  claim_id uuid PRIMARY KEY REFERENCES claims(id),
  due_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  done boolean NOT NULL DEFAULT false,
  outcome jsonb
);
CREATE INDEX claim_auto_triage_due ON claim_auto_triage (due_at) WHERE NOT done;

ALTER TABLE claim_ai_reviews ADD COLUMN trigger text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual', 'auto'));
-- Automatic reviews have no requesting user.
ALTER TABLE claim_ai_reviews ALTER COLUMN requested_by DROP NOT NULL;
ALTER TABLE claim_ai_reviews ADD CONSTRAINT claim_ai_reviews_requester CHECK (trigger = 'auto' OR requested_by IS NOT NULL);
