-- 003: Extract and Landing on the server.

ALTER TABLE control.import_batch
  ALTER COLUMN source_id DROP NOT NULL,               -- records pushed through the API have no configured source
  ADD COLUMN columns jsonb;                           -- column names of the file; landing rows hold the cells in this order

-- Records pushed through POST /api/v1/records: which version a client sent last, and into which batch.
-- Identifiers and a keyed hash only; the values are in landing.
CREATE TABLE control.pushed_record (
  internal_record_id  text PRIMARY KEY,
  household_serial    text,
  batch_id            text NOT NULL REFERENCES control.import_batch(id),
  version             integer NOT NULL,
  content_hash        text NOT NULL,
  system_values       jsonb NOT NULL,                 -- record_status, country_code, data_source, synthetic
  received_at         timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL
);
CREATE INDEX import_batch_open_push_idx ON control.import_batch (submitted_by) WHERE origin = 'PUSH' AND status = 'RECEIVED';
