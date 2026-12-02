-- Policy wording: numbered coverage, exclusion and condition clauses (AC-PRD-02). Published in ProductUpdated so
-- the claims assistant can ground coverage answers in them (AC-AI-05).
ALTER TABLE products ADD COLUMN clauses jsonb NOT NULL DEFAULT '[]'::jsonb;
