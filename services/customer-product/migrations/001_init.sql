CREATE TABLE customers (
  id uuid PRIMARY KEY, -- equals the client's identity userId
  email text NOT NULL,
  full_name text NOT NULL,
  date_of_birth date,
  phone text,
  address jsonb,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  description text,
  status text NOT NULL CHECK (status IN ('draft', 'active', 'retired')),
  currency text NOT NULL DEFAULT 'USD',
  bounds jsonb NOT NULL,
  coverages jsonb NOT NULL,
  pricing jsonb NOT NULL,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
