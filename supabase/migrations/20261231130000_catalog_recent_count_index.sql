SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = to_regclass('public.idx_version_history_observed_winget')
          AND NOT indisvalid
    ) THEN
        RAISE EXCEPTION 'idx_version_history_observed_winget is invalid; drop it concurrently and retry';
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_version_history_observed_winget
    ON public.version_history (created_at DESC, id DESC) INCLUDE (winget_id);

-- At 95,379 rows, 977 inserts are less than a quarter of the 4,289 recent rows.
-- Even HOT updates clear visibility. Batch those changes at about 1,454 dead
-- tuples to limit vacuum frequency on a 150 MB table on a 1 GB server.
ALTER TABLE public.version_history SET (
    autovacuum_vacuum_insert_threshold = 500,
    autovacuum_vacuum_insert_scale_factor = 0.005,
    autovacuum_vacuum_threshold = 500,
    autovacuum_vacuum_scale_factor = 0.01
);
