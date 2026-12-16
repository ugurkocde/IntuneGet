-- Exercise the indexed portions of the held-installer claim and VT metadata
-- readiness helpers on mixed-case hashes and a mix of eligible and stale rows.
begin;

insert into public.qa_candidates
  (winget_id, version, architecture, installer_sha256, test_level, status)
select 'IndexFixture.VtClaim' || g, '1', 'x64',
  upper(encode(sha256(('vt-claim-candidate-' || g)::bytea), 'hex')),
  'psadt-package', case when g % 2 = 0 then 'passed' else 'superseded' end
from generate_series(1, 20000) g;

insert into public.installer_health
  (cache_key, winget_id, version, architecture, installer_url, expected_sha256, status)
select 'vt-claim-index-' || g, 'IndexFixture.VtClaim', '1', 'x64',
  'https://example.com/installer.exe',
  upper(encode(sha256(('vt-claim-health-' || g)::bytea), 'hex')),
  case when g % 40 = 0 then 'quarantined' else 'healthy' end
from generate_series(1, 12000) g;

analyze public.qa_candidates;
analyze public.installer_health;

-- New rows in this transaction have no all-visible pages yet. Check that the
-- claim can use the indexes independently of the fixture's heap visibility.
set local enable_seqscan = off;

do $$
declare
  candidate_plan json;
  quarantine_plan json;
begin
  -- The planner can hash the claim's EXISTS into this uncorrelated set.
  execute $plan$explain (format json)
    select distinct lower(c.installer_sha256)
    from public.qa_candidates c
    where c.test_level = 'psadt-package' and c.status <> 'superseded'
  $plan$ into candidate_plan;

  execute $plan$explain (format json)
    select 1 from public.installer_health h
    where lower(h.expected_sha256) = encode(sha256('vt-claim-health-40'::bytea), 'hex')
      and h.status = 'quarantined'
  $plan$ into quarantine_plan;

  if candidate_plan::text not like '%qa_candidates_recheck_eligible_hash_idx%'
    or quarantine_plan::text not like '%installer_health_quarantined_hash_idx%' then
    raise exception 'Missing VT claim index access (eligibility: %, quarantine: %)',
      candidate_plan::text like '%qa_candidates_recheck_eligible_hash_idx%',
      quarantine_plan::text like '%installer_health_quarantined_hash_idx%';
  end if;
  raise notice 'VT claim plans use eligibility and quarantine indexes';
end;
$$;

rollback;
