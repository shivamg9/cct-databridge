-- 004: Transform on the server.

-- Where Transform keeps its progress: one line per row, filled chunk by chunk, emptied when the batch is done.
-- UNLOGGED (fast): if PostgreSQL itself crashes it is emptied, and Transform starts again from Landing.
CREATE UNLOGGED TABLE staging.work_row (
  batch_id            text NOT NULL,
  row_no              integer NOT NULL,
  serial              text NOT NULL,                        -- "(row 12)" for a row without a household serial
  record_id           text,
  status              text NOT NULL,                        -- VALID | FAILED | DUPLICATE | HELD | UNCHANGED
  issues              jsonb NOT NULL DEFAULT '[]',
  nin_hash            text,
  match_key           text,
  person_key          text,                                 -- same person within the household (name + date of birth)
  content_hash        text,
  kind                text NOT NULL DEFAULT 'NEW',
  matched_loaded_id   bigint,
  warnings            jsonb NOT NULL DEFAULT '[]',
  possible_duplicate  jsonb,
  record              jsonb,
  PRIMARY KEY (batch_id, row_no)
);
CREATE INDEX work_row_household_idx ON staging.work_row (batch_id, serial, row_no);

ALTER TABLE staging.member ADD COLUMN warnings jsonb NOT NULL DEFAULT '[]';

-- The fields behind every stored match_key. When the setting no_nin_match_fields changes, the next Transform
-- computes the stored keys again before it compares anything.
CREATE TABLE control.match_key_fields (
  only_row  boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  fields    jsonb NOT NULL
);

-- People in batches that were approved and are not in loaded.record yet.
CREATE VIEW staging.approved_member AS
  SELECT m.* FROM staging.member m
  JOIN staging.household h ON h.batch_id = m.batch_id AND h.serial = m.serial
  JOIN control.import_batch b ON b.id = m.batch_id
  WHERE b.status IN ('APPROVED', 'LOADING', 'RETURNED_FOR_REVIEW', 'ACKNOWLEDGED', 'PARTIALLY_LOADED', 'LOADED')
    AND h.status NOT IN ('ACCEPTED', 'REFUSED', 'REVIEW_REJECTED');

-- People in batches that wait for a decision.
CREATE VIEW staging.pending_member AS
  SELECT m.* FROM staging.member m JOIN control.import_batch b ON b.id = m.batch_id
  WHERE b.status IN ('TRANSFORMED', 'PENDING_APPROVAL') OR (b.status = 'REJECTED' AND b.reject_route = 'SUSPICIOUS_UPDATES');

-- The batch hash: over every staged member and the household it belongs to. The approval is tied to it.
CREATE FUNCTION staging.batch_hash(batch text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(COALESCE(string_agg(
    encode(sha256(convert_to(concat_ws('|', m.row_no, m.serial, m.record_id, m.nin_hash, m.content_hash, m.kind, m.matched_loaded_id, m.record::text), 'UTF8')), 'hex'),
    '' ORDER BY m.row_no), ''), 'UTF8')), 'hex')
  FROM staging.member m WHERE m.batch_id = batch
$$;

-- Batches validated in the browser and still waiting for approval go through Transform on the server. Their rows
-- move from batch_row to landing at the next start (server/etl/transform.js, adoptBrowserBatches).
INSERT INTO control.batch_event (batch_id, kind, from_status, to_status, actor, detail)
  SELECT id, 'STATUS', status, 'RECEIVED', 'system', '{"note": "Upgrade: the server checks this batch again"}' FROM control.import_batch WHERE status = 'PENDING_APPROVAL';
INSERT INTO control.audit_log (actor, action, target, detail, origin)
  SELECT 'system', 'BATCH_RECEIVED', id, 'Upgrade: the server checks this batch again', 'server' FROM control.import_batch WHERE status = 'PENDING_APPROVAL';
UPDATE control.import_batch SET status = 'RECEIVED', approval_requested_at = NULL WHERE status = 'PENDING_APPROVAL';
