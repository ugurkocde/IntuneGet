-- Append to the mixed-lease fixture. Only the first six analyses are unresolved.
-- 1 exhausted its attempts, 2 is cooling down, 3 has a stale identity, 4 and
-- 5 tie on recording time, and 6 was recorded later but has an older lookup.
update public.qa_candidates
set installer_sha256=repeat('a',56)||lpad(to_hex(github_run_id::int),8,'0');
update public.qa_vt_metadata_rechecks q set sha256=c.installer_sha256
from public.qa_candidates c where c.id=q.candidate_id;
insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,
  architecture,manifest_installer_url,execution_installer_url,preflight_cache_key,
  verified_at,dispatch_started_at,dispatch_attempt,profile_sha256,github_run_id,
  upload_url_reserved_at,upload_reserved_at,analysis_id,analysis_recorded_at,outcome)
select installer_sha256,id,winget_id,version,architecture,installer_url,installer_url,
  'qa-vt-terminal:fixture',now()-interval '2 hours',dispatched_at,attempts,
  package_profile_sha256,github_run_id,now()-interval '91 minutes',now()-interval '90 minutes',
  'synthetic_analysis_id',now()-case when github_run_id='6' then interval '50 minutes'
    else interval '89 minutes' end,'submitted'
from public.qa_candidates;
update public.qa_candidates set attempts=2 where github_run_id='3';
insert into public.catalog_file_reputation(sha256,status)
select installer_sha256,'found' from public.qa_candidates where github_run_id::int>6;
insert into public.qa_vt_requests(sha256,operation,reserved_at,candidate_id)
select installer_sha256,'analysis_lookup',now()-make_interval(mins=>n),id
from public.qa_candidates cross join lateral unnest(case github_run_id
  when '1' then array[80,60,40] when '2' then array[30,1] when '4' then array[20,15]
  when '5' then array[]::int[] else array[35] end) n;
analyze public.qa_vt_requests;
analyze public.catalog_file_reputation;
analyze public.qa_vt_submission_intents;
