-- DataBridge database (PostgreSQL 14+). Idempotent: safe to run on every start.
--
-- What is stored, and why:
--   configuration   app_user, source, mapping_version, destination      kept until changed (mappings are versioned)
--   staging         import_batch, batch_row                              batch summary kept; row values purged after
--                                                                        DATABRIDGE_STAGING_RETENTION_DAYS (default 30)
--   outbox          outbound_record, nsr_delivery                        records waiting to go to / sent to the NSIPA Registry
--   audit           audit_log                                            append-only (a trigger refuses UPDATE and DELETE)
--
-- DataBridge never compares a batch with earlier batches: staging rows are kept for review and audit only.
-- Matching people across batches and sources is the NSIPA Registry's job.

CREATE TABLE IF NOT EXISTS app_user (
  email          text PRIMARY KEY,
  name           text NOT NULL,
  role           text NOT NULL CHECK (role IN ('PLATFORM_ADMIN', 'INGESTION_OPERATOR', 'APPROVER')),
  password_hash  text NOT NULL,                       -- scrypt$<salt>$<hash>; never the password
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- One row per source registry or upload channel. Connection settings live in config; secrets never do
-- (config.authRef is a vault reference).
CREATE TABLE IF NOT EXISTS source (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  removed     boolean NOT NULL DEFAULT false,         -- soft delete: history keeps pointing at it
  config      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);

-- Source column -> registry field rules. Every publish is a new version; the highest version is current.
CREATE TABLE IF NOT EXISTS mapping_version (
  source_id          text NOT NULL REFERENCES source(id),
  version            integer NOT NULL,
  rows               jsonb NOT NULL,
  transform_version  text,
  note               text,
  published_at       timestamptz NOT NULL DEFAULT now(),
  published_by       text,
  PRIMARY KEY (source_id, version)
);

-- Target system(s). Today one: the NSIPA Registry.
CREATE TABLE IF NOT EXISTS destination (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  config      jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);

CREATE SEQUENCE IF NOT EXISTS import_batch_seq;

-- One uploaded file (or one API pull) = one batch. Status: AWAITING_APPROVAL -> APPROVED | RETURNED;
-- APPROVED -> TRANSFERRED. The person who submits can never be the person who approves.
CREATE TABLE IF NOT EXISTS import_batch (
  id                text PRIMARY KEY,
  source_id         text NOT NULL REFERENCES source(id),
  source_name       text NOT NULL,                    -- as it was named when the batch was made
  mode              text NOT NULL CHECK (mode IN ('IMPORT', 'API')),
  file_name         text,
  file_checksum     text,                             -- sha256 of the uploaded file
  file_meta         jsonb,
  mapping_version   integer NOT NULL,
  validation_ref    text,
  sim               jsonb,
  status            text NOT NULL CHECK (status IN ('AWAITING_APPROVAL', 'APPROVED', 'RETURNED', 'TRANSFERRED')),
  rows_uploaded     integer NOT NULL,
  rows_passed       integer NOT NULL,
  rows_with_issues  integer NOT NULL,
  rows_excluded     integer NOT NULL,
  submitted_by      text NOT NULL,
  submitted_at      timestamptz NOT NULL DEFAULT now(),
  decided_by        text,
  decided_at        timestamptz,
  decision_reason   text,
  transfer_ref      text,
  transferred_by    text,
  transferred_at    timestamptz,
  transfer_result   jsonb,
  CHECK (decided_by IS NULL OR decided_by <> submitted_by)
);
CREATE INDEX IF NOT EXISTS import_batch_status_idx ON import_batch (status, submitted_at DESC);

-- Staging: each row of the batch as read (raw) and as mapped, with its check result. Shown to the approver
-- under Reconcile records. Values are purged after the retention period; the batch counts stay.
CREATE TABLE IF NOT EXISTS batch_row (
  batch_id    text NOT NULL REFERENCES import_batch(id) ON DELETE CASCADE,
  row_no      integer NOT NULL,
  source_ref  text,
  status      text NOT NULL,                          -- ACCEPTED | INVALID | DUPLICATE (in this file) | ...
  raw         jsonb,
  mapped      jsonb,
  issues      jsonb,
  PRIMARY KEY (batch_id, row_no)
);

-- Outbox for the NSIPA Registry webhook (and the OpenG2P push/pull API): the latest version of each record.
CREATE TABLE IF NOT EXISTS outbound_record (
  internal_record_id  text PRIMARY KEY,
  record              jsonb NOT NULL,
  meta                jsonb NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- One message (one or more households) sent to the NSIPA Registry, with its attempts and acknowledgement.
CREATE TABLE IF NOT EXISTS nsr_delivery (
  id          text PRIMARY KEY,
  status      text NOT NULL,
  doc         jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Who did what, when. Identifiers and outcomes only, never record values.
CREATE TABLE IF NOT EXISTS audit_log (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  actor     text NOT NULL,
  role      text,
  action    text NOT NULL,
  target    text,
  outcome   text NOT NULL DEFAULT 'SUCCESS',
  detail    text,
  origin    text NOT NULL DEFAULT 'console',          -- console | server | nsr
  trace_id  text
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_target_idx ON audit_log (target);

CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log;
CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
