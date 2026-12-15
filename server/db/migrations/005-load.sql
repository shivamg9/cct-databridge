-- 005: Load and Reconcile on the server.

-- A message to the NSIPA Registry belongs to one approved batch. Its state is in columns, so any process can claim
-- it; the household values are in payload (encrypted) and are removed once the registry has answered for good.
ALTER TABLE control.nsr_delivery
  ADD COLUMN batch_id         text REFERENCES control.import_batch(id), -- empty for messages from before approval was required
  ADD COLUMN payload          jsonb,
  ADD COLUMN next_attempt_at  timestamptz,
  ADD COLUMN lease_owner      text,
  ADD COLUMN lease_until      timestamptz,                  -- set while a process is sending it
  ADD COLUMN idempotency_key  text;
CREATE UNIQUE INDEX nsr_delivery_key_idx ON control.nsr_delivery (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX nsr_delivery_open_idx ON control.nsr_delivery (next_attempt_at NULLS FIRST, created_at) WHERE status IN ('PENDING', 'RETRY_SCHEDULED');
CREATE INDEX nsr_delivery_batch_idx ON control.nsr_delivery (batch_id);

-- Household: STAGED -> QUEUED -> ACCEPTED | REFUSED | UNCERTAIN (asks for a check) | FAILED (asks for a retry);
-- RETURNED by the re-check before Load -> STAGED again or REVIEW_REJECTED, as the approver decides.
ALTER TABLE staging.household ADD CONSTRAINT household_status_check
  CHECK (status IN ('STAGED', 'QUEUED', 'ACCEPTED', 'REFUSED', 'UNCERTAIN', 'FAILED', 'RETURNED', 'REVIEW_REJECTED'));
CREATE INDEX household_status_idx ON staging.household (batch_id, status);
CREATE INDEX loaded_record_household_batch_idx ON loaded.record (batch_id, household_serial);

-- Records pushed or uploaded before batches existed. At the next start, those in a message the NSIPA Registry
-- acknowledged move to loaded.record (server/etl/load.js, adoptEarlierRecords); the rest were never approved and
-- stay here, out of every send path.
ALTER TABLE control.outbound_record RENAME TO legacy_outbound_record;
ALTER TABLE control.legacy_outbound_record ADD COLUMN checked boolean NOT NULL DEFAULT false;
