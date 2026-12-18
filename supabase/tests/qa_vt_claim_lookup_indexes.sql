-- Exercise the indexed quarantine lookup used by terminal public-source and
-- post-analysis readiness helpers on mixed-case hashes.
begin;

insert into public.installer_health
  (cache_key, winget_id, version, architecture, installer_url, expected_sha256, status)
select 'vt-claim-index-' || g, 'IndexFixture.VtClaim', '1', 'x64',
  'https://example.com/installer.exe',
  upper(encode(sha256(('vt-claim-health-' || g)::bytea), 'hex')),
  case when g % 40 = 0 then 'quarantined' else 'healthy' end
from generate_series(1, 12000) g;

analyze public.installer_health;

-- New rows in this transaction have no all-visible pages yet. Check that the
-- quarantine lookup can use the index independently of heap visibility.
set local enable_seqscan = off;

do $$
declare
  quarantine_plan json;
begin
  execute $plan$explain (format json)
    select 1 from public.installer_health h
    where lower(h.expected_sha256) = encode(sha256('vt-claim-health-40'::bytea), 'hex')
      and h.status = 'quarantined'
  $plan$ into quarantine_plan;

  if quarantine_plan::text not like '%installer_health_quarantined_hash_idx%' then
    raise exception 'Missing VT quarantine index access (plan: %)', quarantine_plan;
  end if;
  raise notice 'VT quarantine lookup plan uses installer_health_quarantined_hash_idx';
end;
$$;

rollback;
