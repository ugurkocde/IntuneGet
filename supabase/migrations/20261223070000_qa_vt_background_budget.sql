begin;

-- Keep the claim cutoff aligned with reserve_qa_vt_request (450 daily, 150
-- reserved for dispatch) and qa_vt_candidate_lookup_retry_at (450 daily).
-- Both claim functions leave six background slots for one full submission:
-- one hash lookup, two upload calls, and up to three analysis lookups.
do $migration$
declare
  patch record;
  definition text;
  patched text;
begin
  for patch in select * from (values
    ('public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)',
$old$  reservation := public.reserve_qa_vt_request(p_sha256,p_operation,p_lease is not null);$old$,
$new$  -- A provider 404 has already been recorded before either upload call.
  reservation := public.reserve_qa_vt_request(p_sha256,p_operation,
    p_lease is not null or (c.status not in ('dispatched','running')
      and p_operation in ('hash_lookup','analysis_lookup')));$new$),
    ('public.claim_qa_vt_coverage_upload(text)',
$old$  if exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp) then$old$,
$new$  if exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp)
    or (select count(*) from public.qa_vt_requests where reserved_at>stamp-interval '24 hours') >= 450 - 150 - 6 then$new$),
    ('public.claim_qa_vt_metadata_recheck(text,boolean)',
$old$  if lane='public' then$old$,
$new$  -- The lane order is already set from caller capability. Narrow that
  -- capability only for new offers, including preflight in the metadata lane.
  p_public_capable := p_public_capable and
    (select count(*) from public.qa_vt_requests where reserved_at>stamp-interval '24 hours') < 450 - 150 - 6;
  if lane='public' then$new$),
    ('public.claim_qa_vt_metadata_recheck(text,boolean)',
$old$    select i.* into submission from (
      -- Keep the cheap eligibility filter ahead of the public submission helpers.$old$,
$new$    if not p_public_capable then continue; end if;
    select i.* into submission from (
      -- Keep the cheap eligibility filter ahead of the public submission helpers.$new$)
  ) as patches(signature,old_text,new_text) loop
    definition := replace(pg_get_functiondef(patch.signature::regprocedure), E'\r\n', E'\n');
    patched := replace(definition,patch.old_text,patch.new_text);
    if length(patched)-length(definition) <> length(patch.new_text)-length(patch.old_text) then
      raise exception 'Unexpected VirusTotal budget patch in %: %',patch.signature,patch.old_text;
    end if;
    execute patched;
  end loop;
end;
$migration$;

commit;
