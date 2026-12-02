-- Policy wording for retrieval-augmented answers in the claims assistant (AC-AI-05).
-- Projection of ProductUpdated (customer-product owns the wording); only the latest product version is kept.

-- Which product and coverages each claimable policy has (from PolicyActivated).
ALTER TABLE policies ADD COLUMN product_id uuid;
ALTER TABLE policies ADD COLUMN product_name text;
ALTER TABLE policies ADD COLUMN coverage_codes jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE products (
  id uuid PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  version int NOT NULL
);

CREATE TABLE product_clauses (
  product_id uuid NOT NULL REFERENCES products (id),
  ref text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('coverage', 'exclusion', 'condition')),
  coverage_code text,
  title text NOT NULL,
  body text NOT NULL,
  -- Titles weigh more than body text when ranking.
  tsv tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', body), 'B')) STORED,
  PRIMARY KEY (product_id, ref)
);
CREATE INDEX product_clauses_tsv ON product_clauses USING gin (tsv);
