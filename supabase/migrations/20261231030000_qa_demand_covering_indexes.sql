-- Cover deployment recency, enabled policies and both catalog coverage checks.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';

CREATE INDEX IF NOT EXISTS upload_history_demand_idx
  ON public.upload_history(winget_id, deployed_at);

CREATE INDEX IF NOT EXISTS app_update_policies_demand_idx
  ON public.app_update_policies(winget_id)
  WHERE policy_type = 'auto_update' AND is_enabled IS TRUE;

CREATE INDEX IF NOT EXISTS qa_candidates_demand_coverage_idx
  ON public.qa_candidates(winget_id, version)
  INCLUDE (catalog_version_at_enqueue)
  WHERE test_level = 'psadt-package'
    AND status <> 'superseded'
    AND test_config @> '{"profileKind":"catalog-default"}'::jsonb;

-- Refresh all-visible bits after batches of new uploads and policy changes.
-- Uploads rarely produce dead rows, so use the insert trigger there.
ALTER TABLE public.upload_history SET (
  autovacuum_vacuum_insert_threshold = 250,
  autovacuum_vacuum_insert_scale_factor = 0.02
);
ALTER TABLE public.app_update_policies SET (
  autovacuum_vacuum_scale_factor = 0.05
);

ANALYZE public.upload_history;
ANALYZE public.app_update_policies;
ANALYZE public.qa_candidates;
