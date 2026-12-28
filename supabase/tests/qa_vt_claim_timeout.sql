-- Synthetic PG17 fixture for the isolated ledger contract database only.
truncate public.qa_candidates,public.packaging_jobs,public.qa_installer_security_holds,
  public.qa_vt_requests,public.qa_vt_metadata_rechecks,public.qa_vt_submission_intents,
  public.catalog_file_reputation cascade;
alter table public.packaging_jobs add column if not exists qa_resume_due_at timestamptz;
create index idx_packaging_jobs_qa_resume_due on public.packaging_jobs(qa_resume_due_at,id)
  where status='awaiting_qa';

create function public.fixture_hash(n integer) returns text language sql immutable as $$
  select lpad(to_hex(n),64,'0')
$$;
select setseed(0.271);
insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,test_level,status,
  priority,phase,finished_at,github_run_id,package_profile_sha256,next_retry_at)
select md5(n::text)::uuid,'Fixture.'||n,'1','x64',upper(public.fixture_hash(
  case when n between 3801 and 4900 then n-3800 else n end)),
  case when n between 3801 and 4900 then 'other' else 'psadt-package' end,
  case when n>25980 then 'error' when n%7=0 then 'superseded'
    when n<=3800 then 'queued' else 'passed' end,
  case when n%19<>0 then floor(random()*20)::integer end,
  case when n>25980 then 'publishing' end,now()-floor(random()*30+2)*interval '1 hour',
  n::text,repeat('B',64),case when n%3=0 then now()+interval '1 day' end
from generate_series(1,26000) n;

insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,next_check_at,
  recheck_lease,recheck_lease_expires_at,released_at)
select public.fixture_hash(n),1,now()-interval '10 days',
  case when n>3000 then now()+interval '1 day' when n=1 then now()-interval '5 days'
    else now()-floor(random()*24+1)*interval '1 hour' end,
  case when n%53=0 then gen_random_uuid() end,
  case when n%53=0 then now()+interval '1 hour' end,
  case when n%61=0 then now() end
from generate_series(1,3800) n;

insert into public.qa_vt_requests(sha256,operation,reserved_at,recheck_lease)
select public.fixture_hash(case when n between 3001 and 3020 then n-3000 else n end),
  case when n between 3001 and 3020 then 'reanalyse' else 'hash_lookup' end,
  now()-case when n between 3001 and 3020 then interval '1 day'
    when n<=1200 then interval '2 days' else interval '8 days' end,
  case when n%4=0 then gen_random_uuid() end
from generate_series(1,16500) n;

insert into public.packaging_jobs(status,installer_sha256,qa_candidate_id)
select case when n<=104 then 'awaiting_qa' else 'completed' end,
  case when n%2=1 then upper(public.fixture_hash(h)) end,
  case when n%2=0 then md5(h::text)::uuid end
from generate_series(1,28000) n cross join lateral (
  select case when n<=8 then n else 3000+n end h
) hashes;

insert into public.catalog_file_reputation(sha256,status,engine_count_version,malicious,suspicious,
  total_engines,analyzed_at,checked_at,retry_after)
select lower(installer_sha256),'found',2,0,0,70,now()-interval '1 hour',now(),now()+interval '1 day'
from public.qa_candidates where github_run_id::integer>14000;
insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,retry_at,
  state,last_http_status,malicious,suspicious,total_engines,analyzed_at,checked_at)
select id,sha256,package_profile_sha256,github_run_id,now(),'resolved',200,0,0,
  case when random()<0.5 then 69 else 70 end,analyzed_at,checked_at
from public.qa_candidates join public.catalog_file_reputation on sha256=lower(installer_sha256);
analyze public.qa_candidates;
analyze public.qa_installer_security_holds;
analyze public.qa_vt_requests;
analyze public.packaging_jobs;
analyze public.catalog_file_reputation;
analyze public.qa_vt_metadata_rechecks;
