CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  actor_id text NOT NULL,
  action text NOT NULL,
  target_id uuid,
  row_count integer CHECK (row_count >= 0)
);

CREATE TABLE founding_interests (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  email text,
  display_name text,
  recognition text NOT NULL CHECK (recognition IN ('anonymous', 'named')),
  locale text CHECK (locale IN ('en','pt','es','fr','de','ja','ko','zh-CN','zh-TW','ar','hi')),
  consent_version text NOT NULL,
  verified_at timestamptz,
  withdrawn_at timestamptz,
  verification_code_hash text,
  code_expires_at timestamptz,
  failed_attempts smallint NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  retention_until timestamptz NOT NULL,
  CHECK ((verification_code_hash IS NULL) = (code_expires_at IS NULL)),
  CHECK (verified_at IS NULL OR verification_code_hash IS NULL),
  CHECK (withdrawn_at IS NULL OR (email IS NULL AND display_name IS NULL AND locale IS NULL AND verification_code_hash IS NULL)),
  CHECK (recognition = 'anonymous' OR (email IS NOT NULL AND display_name IS NOT NULL))
);
CREATE UNIQUE INDEX founding_interests_email_key ON founding_interests(email);
CREATE INDEX founding_interests_expiry ON founding_interests(retention_until);
CREATE INDEX founding_interests_feed ON founding_interests(created_at DESC, id DESC) WHERE verified_at IS NOT NULL OR withdrawn_at IS NOT NULL;
