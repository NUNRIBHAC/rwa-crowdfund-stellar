-- These tables are a synthetic, non-payment workspace, separate from testnet campaign state.
-- The current CommunityState account key is not a UUID. Bridge only these
-- explicitly provisioned accounts instead of migrating global identities here.
CREATE TABLE founding_user_refs (
  id uuid PRIMARY KEY,
  account_key text NOT NULL UNIQUE,
  role text CHECK (role IN ('admin', 'operator', 'compliance_reviewer'))
);
CREATE TABLE founding_offer_campaigns (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  label text NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 200),
  synthetic boolean NOT NULL DEFAULT true CHECK (synthetic)
);
CREATE TABLE offer_versions (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  campaign_id uuid NOT NULL REFERENCES founding_offer_campaigns(id),
  version integer NOT NULL CHECK (version > 0),
  authored_by uuid NOT NULL REFERENCES founding_user_refs(id),
  instrument_class text,
  min_ticket_eur numeric CHECK (min_ticket_eur > 0),
  max_ticket_eur numeric CHECK (max_ticket_eur >= min_ticket_eur),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms) = 'object'),
  status text GENERATED ALWAYS AS (CASE WHEN published_at IS NOT NULL THEN 'published' WHEN approved_at IS NOT NULL THEN 'approved' ELSE 'draft' END) STORED,
  translations jsonb NOT NULL CHECK (jsonb_typeof(translations) = 'object'),
  approved_by uuid REFERENCES founding_user_refs(id),
  approved_at timestamptz,
  published_by uuid REFERENCES founding_user_refs(id),
  published_at timestamptz,
  UNIQUE(campaign_id, version),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (approved_by IS NULL OR approved_by <> authored_by),
  CHECK ((published_by IS NULL) = (published_at IS NULL)),
  CHECK (published_at IS NULL OR approved_at IS NOT NULL)
);
CREATE TABLE kiis_documents (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  offer_version_id uuid NOT NULL REFERENCES offer_versions(id),
  version integer NOT NULL CHECK (version > 0),
  locale text NOT NULL CHECK (locale IN ('en','pt','es','fr','de','ja','ko','zh-CN','zh-TW','ar','hi')),
  authored_by uuid NOT NULL REFERENCES founding_user_refs(id),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  file_url text NOT NULL CHECK (length(trim(file_url)) BETWEEN 1 AND 1024),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  status text GENERATED ALWAYS AS (CASE WHEN approved_at IS NOT NULL THEN 'approved' ELSE 'draft' END) STORED,
  approved_by uuid REFERENCES founding_user_refs(id),
  approved_at timestamptz,
  UNIQUE(offer_version_id, locale, version),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (approved_by IS NULL OR approved_by <> authored_by)
);
CREATE FUNCTION prevent_frozen_offer_edits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL OR (OLD.approved_at IS NOT NULL AND (
    TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'published_at' - 'published_by' - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'published_at' - 'published_by' - 'status')
  )) THEN
    RAISE EXCEPTION 'approved offer content or published version is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER frozen_offer_edits BEFORE UPDATE OR DELETE ON offer_versions FOR EACH ROW EXECUTE FUNCTION prevent_frozen_offer_edits();
CREATE FUNCTION prevent_frozen_kiis_edits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.approved_at IS NOT NULL THEN
    RAISE EXCEPTION 'approved KIIS is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER frozen_kiis_edits BEFORE UPDATE OR DELETE ON kiis_documents FOR EACH ROW EXECUTE FUNCTION prevent_frozen_kiis_edits();
-- Each publish records the precise documents it approved. New KIIS versions cannot silently replace them.
CREATE TABLE offer_published_kiis (
  offer_version_id uuid NOT NULL REFERENCES offer_versions(id),
  locale text NOT NULL,
  kiis_document_id uuid NOT NULL REFERENCES kiis_documents(id),
  PRIMARY KEY (offer_version_id, locale)
);

-- Reserved for later reviewed M9 routes; there is no runtime writer in this patch.
CREATE TABLE kiis_acknowledgements (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  user_id uuid NOT NULL REFERENCES founding_user_refs(id),
  kiis_document_id uuid NOT NULL REFERENCES kiis_documents(id),
  channel text NOT NULL CHECK (channel IN ('web', 'api')),
  acknowledged_at timestamptz NOT NULL,
  UNIQUE(user_id, kiis_document_id),
  UNIQUE(id, user_id)
);
CREATE TABLE appropriateness_assessments (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  user_id uuid NOT NULL REFERENCES founding_user_refs(id),
  mode text NOT NULL CHECK (mode IN ('synthetic')),
  knowledge_score integer CHECK (knowledge_score >= 0),
  knowledge_answers jsonb,
  simulation_result jsonb,
  warning_acknowledged_at timestamptz,
  sophistication_requested_at timestamptz,
  sophistication_decision text CHECK (sophistication_decision IN ('approved', 'denied')),
  decided_by uuid REFERENCES founding_user_refs(id),
  status text NOT NULL CHECK (status IN ('draft', 'completed')),
  completed_at timestamptz,
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  UNIQUE(id, user_id)
);
CREATE TABLE offer_interests (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  user_id uuid NOT NULL REFERENCES founding_user_refs(id),
  offer_version_id uuid NOT NULL REFERENCES offer_versions(id),
  kiis_acknowledgement_id uuid NOT NULL,
  assessment_id uuid NOT NULL,
  investor_type text NOT NULL CHECK (investor_type IN ('sophisticated', 'non_sophisticated')),
  amount_eur numeric NOT NULL CHECK (amount_eur > 0),
  submit_channel text NOT NULL CHECK (submit_channel IN ('web', 'api')),
  submitted_at timestamptz NOT NULL,
  revocable_until timestamptz,
  revoked_at timestamptz,
  revoke_channel text CHECK (revoke_channel IN ('web', 'api')),
  -- No normalized contributions table or money-moving link exists here.
  contribution_id uuid CHECK (contribution_id IS NULL),
  CHECK ((revoked_at IS NULL) = (revoke_channel IS NULL)),
  CHECK (revocable_until IS NULL OR revocable_until >= submitted_at),
  FOREIGN KEY(kiis_acknowledgement_id, user_id) REFERENCES kiis_acknowledgements(id, user_id),
  FOREIGN KEY(assessment_id, user_id) REFERENCES appropriateness_assessments(id, user_id)
);

CREATE FUNCTION guard_published_kiis() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'published KIIS snapshot is immutable' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM offer_versions WHERE id = NEW.offer_version_id AND published_at IS NULL FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM kiis_documents WHERE id = NEW.kiis_document_id AND offer_version_id = NEW.offer_version_id AND locale = NEW.locale AND approved_at IS NOT NULL) THEN
    RAISE EXCEPTION 'KIIS snapshot must match an approved document for an unpublished offer and locale' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER frozen_kiis_snapshot BEFORE INSERT OR UPDATE OR DELETE ON offer_published_kiis FOR EACH ROW EXECUTE FUNCTION guard_published_kiis();
