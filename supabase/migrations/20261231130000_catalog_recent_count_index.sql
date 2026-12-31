SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';

CREATE INDEX IF NOT EXISTS idx_version_history_observed_winget
    ON public.version_history (created_at DESC, id DESC) INCLUDE (winget_id);

-- At 95k rows, vacuum after roughly 5k inserts or dead tuples instead of
-- about 20k. Refresh visibility for index only scans in batches on this wide table.
ALTER TABLE public.version_history SET (
    autovacuum_vacuum_insert_threshold = 1000,
    autovacuum_vacuum_insert_scale_factor = 0.04,
    autovacuum_vacuum_threshold = 1000,
    autovacuum_vacuum_scale_factor = 0.04
);
