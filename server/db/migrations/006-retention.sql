-- 006: Retention. When each store of a batch was emptied, e.g. { "landing": "2026-11-02T01:00:00Z" }.
-- The batch itself, its counts, its events and the loaded records are kept.
ALTER TABLE control.import_batch ADD COLUMN purged jsonb NOT NULL DEFAULT '{}';
