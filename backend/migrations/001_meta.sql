-- Dataset metadata. Lets every API response and report say whether the data in this
-- database came from the real local chain or from the synthetic load-test seed.
CREATE TABLE dataset_meta (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  kind text NOT NULL CHECK (kind IN ('chain', 'synthetic')),
  description text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
