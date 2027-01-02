begin;
set local lock_timeout = '2s';

-- A scripts pin change can leave waiting jobs without a linked candidate.
-- Match the exact payload to its own published profile, then consider both
-- the tested dependencies and three recent distinct Passed hashes per dependency.
-- The gate can resolve a newer installer before it has its own Passed result.
-- Recent bundles provide lookup demand only, never evidence of a verdict.
create or replace function public.qa_vt_customer_dependency_hashes() returns table(sha256 text)
language sql stable security invoker set search_path='' as $$
  with waiting as materialized (
    select distinct j.winget_id,j.version,lower(coalesce(nullif(j.architecture,''),'x64')) as architecture,
      upper(j.installer_sha256) as installer_sha256
    from public.packaging_jobs j where j.status='awaiting_qa' and j.archived_at is null
  ), dependencies as materialized (
    select distinct dep->>'packageIdentifier' as winget_id,dep->>'architecture' as architecture,
      dep->>'installerSha256' as installer_sha256
    from waiting j
    join public.qa_candidates c on c.winget_id=j.winget_id and c.version=j.version
      and c.architecture=j.architecture and c.installer_sha256=j.installer_sha256
      and c.test_level='psadt-package' and c.status='passed' and c.package_profile_sha256 is not null
    join public.qa_package_results p on p.package_profile_sha256=c.package_profile_sha256
      and p.winget_id=c.winget_id and p.tested_version=c.version and p.architecture=c.architecture
      and p.installer_sha256=c.installer_sha256 and p.outcome='Passed'
    cross join lateral jsonb_array_elements(case
      when jsonb_typeof(c.test_config->'packageDependencies')='array' then
        case when jsonb_array_length(c.test_config->'packageDependencies') between 1 and 8
          then c.test_config->'packageDependencies' end
      end) dep
  ), recent as materialized (
    select c.id,c.enqueued_at,c.test_config->'packageDependencies' as bundles
    from public.qa_candidates c
    where exists(select 1 from dependencies)
      and c.test_level='psadt-package'
      and c.enqueued_at>=statement_timestamp()-interval '14 days'
  ), newest as (
    select distinct on (d.winget_id,d.architecture) dep->>'installerSha256' as installer_sha256
    from recent r
    cross join lateral jsonb_array_elements(case when jsonb_typeof(r.bundles)='array' then
      case when jsonb_array_length(r.bundles) between 1 and 8 then r.bundles end
    end) dep
    join (select distinct winget_id,architecture from dependencies) d
      on d.winget_id=dep->>'packageIdentifier' and d.architecture=dep->>'architecture'
    where dep->>'installerSha256' ~ '^[A-Fa-f0-9]{64}$' and dep->>'installerSha256'<>repeat('0',64)
    order by d.winget_id,d.architecture,r.enqueued_at desc,r.id desc,dep->>'installerSha256'
  ), hashes as (
    select installer_sha256 from dependencies
    union all
    select latest.installer_sha256
    from (select distinct winget_id,architecture from dependencies) d
    cross join lateral (
      select lower(p.installer_sha256) as installer_sha256 from public.qa_package_results p
      where p.winget_id=d.winget_id and p.architecture=d.architecture and p.outcome='Passed'
      group by lower(p.installer_sha256)
      order by max(p.tested_at_utc) desc nulls last,lower(p.installer_sha256) limit 3
    ) latest
    union all
    select installer_sha256 from newest
  )
  select distinct lower(h.installer_sha256) from hashes h
  where h.installer_sha256 ~ '^[A-Fa-f0-9]{64}$' and h.installer_sha256<>repeat('0',64)
    and not exists(select 1 from public.qa_installer_security_holds s
      where s.sha256=lower(h.installer_sha256) and s.released_at is null);
$$;
revoke all on function public.qa_vt_customer_dependency_hashes() from public,anon,authenticated,service_role;
grant execute on function public.qa_vt_customer_dependency_hashes() to service_role;

commit;
