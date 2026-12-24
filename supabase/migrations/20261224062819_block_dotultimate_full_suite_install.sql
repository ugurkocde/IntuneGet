-- JetBrains.dotUltimate 2026.3.2 x64 reached the 60-minute lifecycle cap
-- in two isolated QA runs, most recently run 51498537044 on 2026-12-24
-- at 04:34 UTC. The WinGet silent command uses /SpecificProductNames=*
-- and /VsVersion=* to download and install the full suite. The VM's
-- differencing disk grew to about 30 GB and tripped the host disk guard.
-- Narrowing those arguments would change which product is delivered.

insert into public.package_eligibility_blocks (
  winget_id,
  block_code,
  detail,
  source_url
)
values (
  'JetBrains.dotUltimate',
  'unsupported_managed_install',
  'The dotUltimate full-suite web installer exceeds the isolated QA lifecycle time and disk capacity. Individual JetBrains products are evaluated separately for automated deployment.',
  'https://www.jetbrains.com/help/resharper/Installation_Guide.html'
)
on conflict (winget_id) do update
set block_code = excluded.block_code,
    detail = excluded.detail,
    source_url = excluded.source_url,
    updated_at = now();

update public.curated_apps
set is_verified = false
where winget_id = 'JetBrains.dotUltimate';

update public.qa_candidates
set status = 'superseded',
    finished_at = coalesce(finished_at, now()),
    failure_summary = 'This app is not available for automated deployment.',
    updated_at = now()
where winget_id = 'JetBrains.dotUltimate'
  and status in ('queued', 'failed');
