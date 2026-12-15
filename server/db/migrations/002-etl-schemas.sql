-- 002: five schemas for the pipeline, and the 13 batch statuses.
--
--   control   batches, their events, settings, jobs, stored files, users, deliveries, audit log   permanent
--   landing   every row exactly as received (write-once)                                          landing_retention_days
--   staging   complete valid households waiting for approval and load                             until reconciled
--   rejects   held households and duplicate rows, with the reason                                 rejects_retention_days
--   loaded    DataBridge's copy of every record version sent                                      permanent

CREATE SCHEMA IF NOT EXISTS landing;
CREATE SCHEMA IF NOT EXISTS staging;
CREATE SCHEMA IF NOT EXISTS rejects;
CREATE SCHEMA IF NOT EXISTS loaded;

ALTER TABLE public.app_user SET SCHEMA control;
ALTER TABLE public.source SET SCHEMA control;
ALTER TABLE public.mapping_version SET SCHEMA control;
ALTER TABLE public.destination SET SCHEMA control;
ALTER SEQUENCE public.import_batch_seq SET SCHEMA control;
ALTER TABLE public.import_batch SET SCHEMA control;
ALTER TABLE public.batch_row SET SCHEMA control;
ALTER TABLE public.outbound_record SET SCHEMA control;
ALTER TABLE public.nsr_delivery SET SCHEMA control;
ALTER TABLE public.audit_log SET SCHEMA control;
ALTER FUNCTION public.audit_log_append_only() SET SCHEMA control;

-- ---- batches -------------------------------------------------------------------------------------------
ALTER TABLE control.import_batch DROP CONSTRAINT import_batch_status_check;

-- An approval given before batches had a hash does not prove what Load would send, and Load starts by itself
-- on an APPROVED batch. Such a batch goes back to its approver.
INSERT INTO control.audit_log (actor, action, target, detail, origin)
  SELECT 'system', 'BATCH_PENDING_APPROVAL', id, 'Approval by ' || COALESCE(decided_by, '-') || ' withdrawn on upgrade: it was not tied to a batch hash', 'server'
  FROM control.import_batch WHERE status = 'APPROVED';
UPDATE control.import_batch SET decided_by = NULL, decided_at = NULL, decision_reason = NULL WHERE status = 'APPROVED';
UPDATE control.import_batch SET status = CASE status
  WHEN 'AWAITING_APPROVAL' THEN 'PENDING_APPROVAL' WHEN 'APPROVED' THEN 'PENDING_APPROVAL'
  WHEN 'RETURNED' THEN 'REJECTED' WHEN 'TRANSFERRED' THEN 'LOADED' ELSE status END;

ALTER TABLE control.import_batch
  ADD CONSTRAINT import_batch_status_check CHECK (status IN ('RECEIVED', 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'LOADING',
    'RETURNED_FOR_REVIEW', 'ACKNOWLEDGED', 'LOADED', 'PARTIALLY_LOADED', 'RECONCILED', 'STOPPED')),
  ALTER COLUMN rows_uploaded SET DEFAULT 0,
  ALTER COLUMN rows_passed SET DEFAULT 0,
  ALTER COLUMN rows_with_issues SET DEFAULT 0,
  ALTER COLUMN rows_excluded SET DEFAULT 0,
  ADD COLUMN origin           text NOT NULL DEFAULT 'UPLOAD' CHECK (origin IN ('UPLOAD', 'API_SOURCE', 'PUSH')),
  ADD COLUMN rule_version     text,                         -- the validation rules that were applied
  ADD COLUMN batch_hash       text,                         -- over the staged households; the approval is tied to it
  ADD COLUMN parent_batch_id  text REFERENCES control.import_batch(id), -- the batch this one corrects
  ADD COLUMN stage_counts     jsonb NOT NULL DEFAULT '{}',  -- { landing: {...}, transform: {...}, load: {...} }
  ADD COLUMN stop_reason      text,
  ADD COLUMN reject_route     text CHECK (reject_route IN ('WRONG_FILE', 'BAD_VALUES', 'SUSPICIOUS_UPDATES')),
  ADD COLUMN report           jsonb,                        -- reconcile report
  ADD COLUMN landed_at              timestamptz,
  ADD COLUMN transformed_at         timestamptz,
  ADD COLUMN approval_requested_at  timestamptz,
  ADD COLUMN loading_at             timestamptz,
  ADD COLUMN returned_at            timestamptz,
  ADD COLUMN acknowledged_at        timestamptz,
  ADD COLUMN loaded_at              timestamptz,
  ADD COLUMN reconciled_at          timestamptz,
  ADD COLUMN stopped_at             timestamptz,
  ADD CONSTRAINT import_batch_not_own_parent CHECK (parent_batch_id IS NULL OR parent_batch_id <> id);
UPDATE control.import_batch SET loaded_at = transferred_at WHERE status = 'LOADED';
CREATE INDEX import_batch_checksum_idx ON control.import_batch (file_checksum);
CREATE INDEX import_batch_parent_idx ON control.import_batch (parent_batch_id) WHERE parent_batch_id IS NOT NULL;
CREATE INDEX import_batch_submitted_idx ON control.import_batch (submitted_at DESC);

-- Every status change and stage result.
CREATE TABLE control.batch_event (
  id           bigserial PRIMARY KEY,
  batch_id     text NOT NULL REFERENCES control.import_batch(id),
  at           timestamptz NOT NULL DEFAULT now(),
  kind         text NOT NULL CHECK (kind IN ('STATUS', 'STAGE')),
  from_status  text,
  to_status    text,
  actor        text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX batch_event_batch_idx ON control.batch_event (batch_id, id);

-- Business settings an administrator has changed. A key that is not here uses its default (server/etl/settings.js).
CREATE TABLE control.app_setting (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL
);

-- Stored files. The row stays after the file itself is removed, so the checksum still proves what was received.
CREATE TABLE control.file_object (
  id           uuid PRIMARY KEY,
  batch_id     text REFERENCES control.import_batch(id),
  store        text NOT NULL,
  path         text NOT NULL,
  file_name    text NOT NULL,
  mime         text,
  size         bigint NOT NULL,
  sha256       text NOT NULL,
  uploaded_by  text NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX file_object_sha_idx ON control.file_object (sha256);
CREATE INDEX file_object_batch_idx ON control.file_object (batch_id);

-- Background work. A worker claims a job with FOR UPDATE SKIP LOCKED and holds it with a lease; a job whose
-- lease ran out (a crash) is claimed again and continues from the last stored stage.
CREATE TABLE control.job (
  id           bigserial PRIMARY KEY,
  batch_id     text NOT NULL REFERENCES control.import_batch(id),
  kind         text NOT NULL,
  status       text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'DONE', 'FAILED')),
  attempts     integer NOT NULL DEFAULT 0,
  run_after    timestamptz NOT NULL DEFAULT now(),
  lease_owner  text,
  lease_until  timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE UNIQUE INDEX job_one_open_idx ON control.job (batch_id, kind) WHERE status IN ('QUEUED', 'RUNNING');
CREATE INDEX job_due_idx ON control.job (run_after, id) WHERE status IN ('QUEUED', 'RUNNING');

-- ---- landing -------------------------------------------------------------------------------------------
CREATE TABLE landing.raw_row (
  batch_id       text NOT NULL REFERENCES control.import_batch(id),
  row_no         integer NOT NULL,
  raw            jsonb NOT NULL,                            -- the cells as received; an encrypted string when a key is set
  received_at    timestamptz NOT NULL DEFAULT now(),
  file_checksum  text,
  PRIMARY KEY (batch_id, row_no)
);
CREATE FUNCTION landing.write_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'landing.raw_row is write-once';
END $$;
CREATE TRIGGER raw_row_no_update BEFORE UPDATE ON landing.raw_row FOR EACH ROW EXECUTE FUNCTION landing.write_once();

-- ---- staging -------------------------------------------------------------------------------------------
CREATE TABLE staging.household (
  batch_id       text NOT NULL REFERENCES control.import_batch(id),
  serial         text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('NEW', 'UPDATE')),
  status         text NOT NULL DEFAULT 'STAGED',
  name           text,
  member_count   integer NOT NULL,
  content_hash   text NOT NULL,
  warnings       jsonb NOT NULL DEFAULT '[]',               -- e.g. the same person in another pending batch
  review_reason  text,                                      -- why it came back from the re-check before Load
  decided_by     text,
  decided_at     timestamptz,
  delivery_id    text,
  result         jsonb,                                     -- the NSIPA Registry's answer for this household
  PRIMARY KEY (batch_id, serial)
);
CREATE INDEX household_delivery_idx ON staging.household (delivery_id) WHERE delivery_id IS NOT NULL;
CREATE TABLE staging.member (
  batch_id            text NOT NULL,
  row_no              integer NOT NULL,
  serial              text NOT NULL,
  record_id           text NOT NULL,
  nin_hash            text,                                 -- keyed hash, never the NIN itself
  match_key           text,                                 -- keyed hash of no_nin_match_fields, for rows without a NIN
  content_hash        text NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('NEW', 'UPDATE', 'UNCHANGED')),
  matched_loaded_id   bigint,                               -- the loaded version this row was compared with
  possible_duplicate  jsonb,                                -- what it may duplicate; a person decides
  resolution          text CHECK (resolution IN ('NEW_PERSON', 'DUPLICATE')),
  resolved_by         text,
  resolved_at         timestamptz,
  record              jsonb NOT NULL,
  PRIMARY KEY (batch_id, row_no),
  FOREIGN KEY (batch_id, serial) REFERENCES staging.household (batch_id, serial) ON DELETE CASCADE
);
CREATE INDEX member_household_idx ON staging.member (batch_id, serial);
CREATE INDEX member_nin_idx ON staging.member (nin_hash) WHERE nin_hash IS NOT NULL;
CREATE INDEX member_match_idx ON staging.member (match_key) WHERE match_key IS NOT NULL;

-- ---- rejects -------------------------------------------------------------------------------------------
CREATE TABLE rejects.household (
  batch_id     text NOT NULL REFERENCES control.import_batch(id),
  serial       text NOT NULL,
  reason       text NOT NULL,                               -- VALIDATION_FAILED | DUPLICATE | REJECTED_IN_REVIEW ...
  row_count    integer NOT NULL,
  failed_rows  integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, serial)
);
CREATE TABLE rejects.row (
  batch_id    text NOT NULL REFERENCES control.import_batch(id),
  row_no      integer NOT NULL,
  serial      text,
  outcome     text NOT NULL CHECK (outcome IN ('FAILED', 'DUPLICATE', 'HELD')), -- HELD: valid, but its household failed
  issues      jsonb NOT NULL DEFAULT '[]',                  -- [{ rule, field, reason }]
  raw         jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, row_no)
);
CREATE INDEX rejects_row_serial_idx ON rejects.row (batch_id, serial);

-- ---- loaded --------------------------------------------------------------------------------------------
CREATE TABLE loaded.record (
  id                  bigserial PRIMARY KEY,                -- the highest id for a person is the current version
  internal_record_id  text NOT NULL,
  household_serial    text NOT NULL,
  nin_hash            text,
  match_key           text,
  content_hash        text NOT NULL,
  record              jsonb NOT NULL,
  batch_id            text REFERENCES control.import_batch(id),
  delivery_id         text,
  ack_status          text,
  ingest_id           text,                                 -- the NSIPA Registry's reference (correlation ID)
  loaded_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX record_nin_idx ON loaded.record (nin_hash, id DESC) WHERE nin_hash IS NOT NULL;
CREATE INDEX record_match_idx ON loaded.record (match_key, id DESC) WHERE match_key IS NOT NULL;
CREATE INDEX record_person_idx ON loaded.record (internal_record_id, id DESC);
CREATE INDEX record_household_idx ON loaded.record (household_serial);
CREATE INDEX record_batch_idx ON loaded.record (batch_id);
