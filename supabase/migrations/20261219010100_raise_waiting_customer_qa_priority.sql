update public.qa_candidates c
set priority = 2050, updated_at = now()
where c.status = 'queued'
  and c.priority < 2050
  and exists (
    select 1
    from public.packaging_jobs j
    where j.qa_candidate_id = c.id and j.status = 'awaiting_qa'
  );
