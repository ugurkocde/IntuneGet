-- The held-installer claim builds an eligibility set from non-superseded
-- PSADT candidates. Include the filter columns so PostgreSQL can build the
-- normalized hash set from the index. Priority still uses the full index.
create index if not exists qa_candidates_recheck_eligible_hash_idx
  on public.qa_candidates (installer_sha256)
  include (test_level, status)
  where test_level = 'psadt-package' and status <> 'superseded';

-- Terminal public-source and post-analysis readiness both probe this
-- quarantine predicate by normalized hash for each candidate they check.
create index if not exists installer_health_quarantined_hash_idx
  on public.installer_health (lower(expected_sha256))
  where status = 'quarantined';
