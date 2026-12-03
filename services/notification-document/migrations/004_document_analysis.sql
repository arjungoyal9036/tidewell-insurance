-- AC-AI-08: consent to AI reading of claim evidence, and the background analysis of each upload.
ALTER TABLE documents ADD COLUMN ai_consent boolean NOT NULL DEFAULT false;
ALTER TABLE documents ADD COLUMN ai_consent_by text;
ALTER TABLE documents ADD COLUMN ai_consent_at timestamptz;

CREATE TABLE document_analyses (
  document_id uuid PRIMARY KEY REFERENCES documents(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'analysed', 'unreadable', 'not_analysed')),
  reason text CHECK (reason IN ('no_consent', 'no_model', 'failed', 'scanned_pdf')),
  analysis jsonb,
  source text CHECK (source IN ('claude', 'azure-openai')),
  model text,
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- The upload request's correlation id, carried onto DocumentAnalyzed.
  correlation_id text NOT NULL,
  analysed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_analyses_pending ON document_analyses (next_attempt_at) WHERE status = 'pending';
