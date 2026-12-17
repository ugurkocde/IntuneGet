-- Synthetic candidates shared by the timing and result parity contracts.
-- The runner supplies fixture_size and timing as psql variables inside a transaction.
update public.qa_vt_claim_lane set last_lane='metadata';
insert into public.qa_candidates(id,winget_id,version,architecture,github_run_id,
  installer_sha256,package_profile_sha256,test_level,status,phase,finished_at,
  dispatched_at,attempts,enqueued_at,installer_url)
select ('87400000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
  'Fixture.Claim'||n,'1','x64',n::text,lpad(to_hex(n),64,'a'),repeat('B',64),
  'psadt-package','error','publishing',now()-interval '3 hours',
  now()-interval '4 hours',1,now()-interval '5 hours','https://example.invalid/installer'
from generate_series(1,:fixture_size) n;

\if :timing
-- Include active leases so the statistics represent a mixed queue.
insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,
  retry_at,last_http_status,state,lease,lease_expires_at,preflight_lease,preflight_lease_expires_at)
select id,installer_sha256,package_profile_sha256,github_run_id,now()-interval '1 minute',404,
  case when github_run_id::int%20=0 then 'leased' else 'pending' end,
  case when github_run_id::int%20=0 then gen_random_uuid() end,
  case when github_run_id::int%20=0 then now()+interval '10 minutes' end,
  case when github_run_id::int%20=19 then gen_random_uuid() end,
  case when github_run_id::int%20=19 then now()+interval '10 minutes' end
from public.qa_candidates;
-- Include unrelated package blocks so public-source eligibility exercises the
-- production anti-join instead of probing an empty table.
insert into public.qa_package_blocks(winget_id,version,architecture,installer_sha256,block_code,detail)
select 'Fixture.Block'||n,'1','x64',lpad(to_hex(n),64,'b'),'fixture','fixture'
from generate_series(1,1500) n;
insert into public.installer_health(cache_key,winget_id,version,architecture,
  installer_url,expected_sha256,status)
select 'timing-'||n,'Fixture.Health'||n,'1','x64','https://example.invalid/installer',
  upper(lpad(to_hex(n),64,'c')),
  case when n%5=0 then 'quarantined' else 'healthy' end
from generate_series(1,1500) n;
analyze public.installer_health;
analyze public.qa_candidates;
analyze public.qa_vt_metadata_rechecks;
analyze public.qa_package_blocks;
\else
-- 1 has a cached verdict, 2 needs public preflight, 3 exhausted analysis,
-- 4 shares 7's active lease, 5 had a recent request, and 6 has awaiting demand.
-- 8-12 test public-source exclusions. 13-15 repeat the quarantine,
-- package block and security hold exclusions for post-analysis rechecks.
update public.qa_candidates set status='passed' where github_run_id='1';
update public.qa_candidates set installer_sha256=lpad('4',64,'a') where github_run_id='7';
update public.qa_candidates set installer_url='https://10.0.0.1/installer'
where github_run_id='10';
update public.qa_candidates set installer_url='http://example.invalid/installer'
where github_run_id='11';
insert into public.installer_health(cache_key,winget_id,version,architecture,
  installer_url,expected_sha256,status)
select 'parity-'||github_run_id,winget_id,version,architecture,installer_url,
  upper(installer_sha256),'quarantined'
from public.qa_candidates where github_run_id in ('8','13');
insert into public.qa_package_blocks(winget_id,version,architecture,installer_sha256,block_code,detail)
select upper(winget_id),version,architecture,upper(installer_sha256),'fixture','fixture'
from public.qa_candidates where github_run_id in ('9','14');
insert into public.qa_installer_security_holds(sha256,malicious_verdicts)
select installer_sha256,1 from public.qa_candidates where github_run_id in ('12','15');
insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,
  retry_at,last_http_status,state,lease,lease_expires_at)
select id,installer_sha256,package_profile_sha256,github_run_id,
  now()-make_interval(mins=>case when github_run_id in ('4','5') then 10 else 1 end),
  case when github_run_id in ('2','3') or github_run_id::int>=8 then 404 end,
  case when github_run_id='7' then 'leased' else 'pending' end,
  case when github_run_id='7' then gen_random_uuid() end,
  case when github_run_id='7' then now()+interval '10 minutes' end
from public.qa_candidates;
insert into public.packaging_jobs(id,qa_candidate_id,status)
select gen_random_uuid(),id,'awaiting_qa' from public.qa_candidates where github_run_id in ('4','5','6');
insert into public.catalog_file_reputation(sha256,status,malicious,suspicious,total_engines,
  analyzed_at,checked_at,retry_after,engine_count_version)
values(lpad('1',64,'a'),'found',0,0,70,now()-interval '1 hour',now(),now()+interval '1 day',2);
insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,
  architecture,manifest_installer_url,execution_installer_url,preflight_cache_key,
  verified_at,dispatch_started_at,dispatch_attempt,profile_sha256,github_run_id,
  upload_url_reserved_at,upload_reserved_at,analysis_id,analysis_recorded_at,outcome)
select installer_sha256,id,winget_id,version,architecture,installer_url,installer_url,
  'qa-vt-terminal:fixture',now()-interval '2 hours',dispatched_at,attempts,
  package_profile_sha256,github_run_id,now()-interval '91 minutes',now()-interval '90 minutes',
  'synthetic_analysis_id',now()-interval '89 minutes','submitted'
from public.qa_candidates where github_run_id in ('3','13','14','15');
insert into public.qa_vt_requests(sha256,operation,reserved_at,candidate_id,response_recorded_at)
select installer_sha256,'analysis_lookup',now()-make_interval(mins=>n),
  id,now()-make_interval(mins=>n)
from public.qa_candidates cross join unnest(array[80,60,40]) n
where github_run_id in ('3','13','14','15');
insert into public.qa_vt_requests(sha256,operation,reserved_at,metadata_candidate_id)
values(lpad('5',64,'a'),'hash_lookup',now()-interval '30 minutes','87400000-0000-4000-8000-000000000005');
\endif
