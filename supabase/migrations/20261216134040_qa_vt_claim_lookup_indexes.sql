-- Terminal public-source and post-analysis readiness both probe this
-- quarantine predicate by normalized hash for each candidate they check.
set lock_timeout = '2s';

create index if not exists installer_health_quarantined_hash_idx
  on public.installer_health (lower(expected_sha256))
  where status = 'quarantined';

analyze public.installer_health;
