create or replace function public.qa_vt_installed_dependency_entries(p_candidate_id uuid)
returns table(run_id text,run_attempt integer,profile_sha256 text,sha256 text,package_identifier text,dep_order integer)
language plpgsql stable set search_path='' as $$
declare c public.qa_candidates%rowtype; r public.qa_dependency_execution_receipts%rowtype;
  canonical jsonb; entry jsonb; dep jsonb; transport jsonb; position integer;
begin
  select * into c from public.qa_candidates where id=p_candidate_id;
  if not found or c.phase is distinct from 'publishing' or not public.qa_vt_terminal_identity(c.id)
    or (c.finished_at<statement_timestamp()-interval '14 days'
      and not (c.status='passed' and exists(
        select 1 from public.qa_package_results p
        where p.package_profile_sha256=c.package_profile_sha256 and p.winget_id=c.winget_id
          and p.tested_version=c.version and p.architecture=c.architecture
          and p.installer_sha256=c.installer_sha256 and p.github_run_id=c.github_run_id
          and p.outcome='Passed')))
    or not exists(select 1 from public.packaging_jobs j where j.qa_candidate_id=c.id and j.status='awaiting_qa')
    or c.test_config->>'packageProfileCanonicalJson' is null
    or upper(encode(extensions.digest(c.test_config->>'packageProfileCanonicalJson','sha256'),'hex'))
      is distinct from c.package_profile_sha256 then return;end if;
  select e.* into r from public.qa_dependency_execution_receipts e
    where e.candidate_id=c.id and e.run_id=c.github_run_id
    order by e.run_attempt desc limit 1;
  if not found or r.lifecycle_outcome<>'Passed' or r.profile_sha256 is distinct from c.package_profile_sha256
    or r.recorded_at<c.dispatched_at or r.recorded_at>c.finished_at
    or r.receipt->>'sha256' is distinct from r.receipt_sha256
    or r.receipt->>'packageContentSha256' is distinct from r.content_sha256 then return;end if;
  canonical:=(c.test_config->>'packageProfileCanonicalJson')::jsonb;
  if canonical#>>'{app,wingetId}' is distinct from c.winget_id
    or canonical#>>'{app,version}' is distinct from c.version
    or canonical#>>'{app,architecture}' is distinct from c.architecture
    or upper(canonical#>>'{installer,sha256}') is distinct from upper(c.installer_sha256)
    or jsonb_typeof(canonical#>'{installer,packageDependencies}') is distinct from 'array'
    or jsonb_typeof(r.receipt->'entries') is distinct from 'array'
    or jsonb_typeof(c.test_config->'packageDependencies') is distinct from 'array'
    or jsonb_array_length(canonical#>'{installer,packageDependencies}') not between 1 and 8
    or jsonb_array_length(canonical#>'{installer,packageDependencies}')<>jsonb_array_length(r.receipt->'entries')
    or jsonb_array_length(canonical#>'{installer,packageDependencies}')<>jsonb_array_length(c.test_config->'packageDependencies') then return;end if;
  for entry,position in select value,ordinality::integer from jsonb_array_elements(r.receipt->'entries') with ordinality loop
    dep:=canonical#>'{installer,packageDependencies}'->(position-1);
    transport:=c.test_config->'packageDependencies'->(position-1);
    if entry->>'classification' in ('installed','unconfirmed') and entry->>'exitCode' in ('0','3010')
      and entry->'order'=to_jsonb(position) and dep->'order'=to_jsonb(position) and transport->'order'=to_jsonb(position)
      and entry->>'sha256' ~ '^[A-F0-9]{64}$' and entry->>'sha256'<>repeat('0',64)
      and lower(entry->>'sha256')<>lower(c.installer_sha256)
      and entry->>'sha256'=dep->>'sha256' and entry->>'sha256'=upper(transport->>'installerSha256')
      and entry->>'packageIdentifier'=dep->>'packageIdentifier' and entry->>'packageIdentifier'=transport->>'packageIdentifier'
      and entry->>'version'=dep->>'version' and entry->>'version'=transport->>'version'
      and entry->>'architecture'=dep->>'architecture' and entry->>'architecture'=transport->>'architecture'
      and transport->>'installerUrl' ~ '^https://[^/@[:space:]]+(/[^[:space:]]*)?$'
      then
      run_id:=r.run_id;run_attempt:=r.run_attempt;profile_sha256:=r.profile_sha256;
      sha256:=lower(entry->>'sha256');package_identifier:=entry->>'packageIdentifier';dep_order:=position;
      return next;
    end if;
  end loop;
exception when invalid_text_representation then return;
end;
$$;
