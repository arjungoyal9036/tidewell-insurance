-- Advisory AI triage results for assessors (never change claim state by themselves).
CREATE TABLE claim_ai_reviews (
  id uuid PRIMARY KEY,
  claim_id uuid NOT NULL REFERENCES claims (id),
  source text NOT NULL CHECK (source IN ('claude', 'rules')),
  model text,
  review jsonb NOT NULL,
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX claim_ai_reviews_claim ON claim_ai_reviews (claim_id, created_at DESC);
