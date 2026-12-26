-- Disposable diagnostic fixture, inside the caller's seeded transaction.
set local role service_role;
do $test$
declare
  candidate constant uuid := '11111111-1111-4111-8111-111111111111';
  old_id uuid;
  new_id uuid;
  own_row jsonb;
  before_block jsonb;
  admission jsonb;
begin
  select id into strict old_id from public.qa_retest_grants where closed_at is null;
  select to_jsonb(b) into strict before_block from public.qa_package_blocks b;
  select jsonb_build_array(jsonb_build_object(
    'winget_id',winget_id,'version',version,'architecture',architecture,
    'sha256',lower(installer_sha256),'profile_sha256',package_profile_sha256,
    'run_id',github_run_id,'packager_commit',repeat('b',40),'own',true,'carried',false,
    'outcome','Failed','vt_status',null,'malicious',null,'suspicious',null,
    'engines',null,'engine_version',null)) into own_row from public.qa_candidates where id=candidate;
  new_id := public.create_qa_retest_grant(candidate,now()+interval '1 hour',
    'Confirmed lifecycle failure and unrecoverable publication for run 101');
  if (select count(*) from public.qa_retest_grants where closed_at is null) <> 1
    or not exists (select from public.qa_retest_grants where id=old_id and closed_at=now())
    or not exists (select from public.qa_retest_grants where id=new_id and closed_at is null)
    or not public.qa_retest_grant_eligible(candidate)
    or not exists (select from public.qa_candidates where id=candidate and status='queued')
    or exists (select from public.qa_package_results)
    or (select to_jsonb(b) from public.qa_package_blocks b) is distinct from before_block then
    raise exception 'Unexpected regrant state';
  end if;
  admission := public.check_qa_result_publication_admission('local-fixture-only',own_row);
  if admission->>'admitted' is distinct from 'false'
    or admission#>>'{rows,0,reason}' is distinct from 'tuple_blocked' then
    raise exception 'Blocked diagnostic publication changed';
  end if;
end;
$test$;
