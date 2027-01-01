-- Direct Supabase workers write the deployed status before upload_history.
-- Persist intent with the transition so the cleanup cron can safely retry it.
CREATE TABLE IF NOT EXISTS public.direct_packager_policies (
  job_id uuid PRIMARY KEY REFERENCES public.packaging_jobs(id) ON DELETE CASCADE,
  expected_policy text NOT NULL,
  retry_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.direct_packager_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.direct_packager_policies FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.direct_packager_policies TO service_role;
CREATE INDEX IF NOT EXISTS direct_packager_policies_retry ON public.direct_packager_policies(retry_at);

-- A scheduler repair can write exactly the same fields as a settings save.
-- Consume this flag under the policy row lock so a concurrent manual deployment
-- either sees the repaired revision or defers the repair until after recovery.
ALTER TABLE public.app_update_policies
  ADD COLUMN IF NOT EXISTS scheduler_backfill boolean NOT NULL DEFAULT false CHECK (NOT scheduler_backfill);
CREATE OR REPLACE FUNCTION public.defer_packager_backfill()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  revision text := OLD.id::text || ':' || (to_jsonb(OLD.updated_at) #>> '{}');
BEGIN
  IF EXISTS (
    SELECT 1 FROM packaging_jobs j
    LEFT JOIN direct_packager_policies pending ON pending.job_id = j.id
    WHERE j.user_id = OLD.user_id AND j.tenant_id = OLD.tenant_id AND j.winget_id = OLD.winget_id
      AND j.is_auto_update IS NOT TRUE
      AND (pending.expected_policy = revision OR (j.status = 'deployed' AND
        regexp_replace(j.package_config->>'pendingPackagerPolicy', '^saving:[0-9]+:', '') = revision))
  ) THEN
    -- The scheduler already treats a zero-row conditional update as a conflict.
    RETURN NULL;
  END IF;
  NEW.scheduler_backfill := false;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS defer_packager_backfill ON public.app_update_policies;
CREATE TRIGGER defer_packager_backfill BEFORE UPDATE OF scheduler_backfill ON public.app_update_policies
  FOR EACH ROW WHEN (NEW.scheduler_backfill) EXECUTE FUNCTION public.defer_packager_backfill();

-- A cleanup lease, worker clock or configuration repair can change timestamp
-- order. Number completions once across all deployment transports.
ALTER TABLE public.packaging_jobs ADD COLUMN IF NOT EXISTS packager_policy_order bigint;
-- Hosted callbacks and HTTP workers drain pending policy writes oldest first.
-- Avoid reading every deployed job's configuration on an empty recovery poll.
CREATE INDEX IF NOT EXISTS packaging_jobs_pending_packager_policy
  ON public.packaging_jobs (updated_at, id)
  WHERE status = 'deployed' AND package_config->>'pendingPackagerPolicy' IS NOT NULL;
CREATE SEQUENCE IF NOT EXISTS public.packager_policy_order_seq;
GRANT USAGE ON SEQUENCE public.packager_policy_order_seq TO service_role;

-- A SELECT FOR UPDATE cannot lock an absent policy. Serialize first inserts
-- with the deployment snapshot for that same user, tenant and package.
CREATE OR REPLACE FUNCTION public.lock_initial_packager_policy()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(NEW.user_id, NEW.tenant_id, NEW.winget_id)::text, 0));
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS lock_initial_packager_policy ON public.app_update_policies;
CREATE TRIGGER lock_initial_packager_policy BEFORE INSERT ON public.app_update_policies
  FOR EACH ROW EXECUTE FUNCTION public.lock_initial_packager_policy();
DROP TRIGGER IF EXISTS lock_initial_packager_policy ON public.packaging_jobs;
CREATE TRIGGER lock_initial_packager_policy BEFORE UPDATE OF status ON public.packaging_jobs
  FOR EACH ROW WHEN (NEW.status = 'deployed' AND OLD.status IS DISTINCT FROM NEW.status
    AND (NEW.packager_id IS NOT NULL OR NEW.callback_run_id IS NOT NULL) AND NEW.is_auto_update IS NOT TRUE)
  EXECUTE FUNCTION public.lock_initial_packager_policy();

CREATE OR REPLACE FUNCTION public.order_packager_policy()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  revision text;
BEGIN
  NEW.packager_policy_order := nextval('public.packager_policy_order_seq');
  -- The HTTP handler can read the policy before another deployment saves it.
  -- Capture manual choices and failed lookups here. A known automatic
  -- revision may predate a settings save, so only tracking may advance it.
  IF NEW.package_config->>'pendingPackagerPolicy' = 'unknown' OR
     (NEW.is_auto_update IS NOT TRUE AND NEW.package_config->>'pendingPackagerPolicy' <> 'history') THEN
    SELECT id::text || ':' || (to_jsonb(updated_at) #>> '{}') INTO revision
      FROM app_update_policies WHERE user_id = NEW.user_id AND tenant_id = NEW.tenant_id
        AND winget_id = NEW.winget_id FOR UPDATE;
    NEW.package_config := jsonb_set(NEW.package_config, '{pendingPackagerPolicy}', to_jsonb(coalesce(revision, 'absent')));
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS order_packager_policy ON public.packaging_jobs;
CREATE TRIGGER order_packager_policy BEFORE UPDATE OF status ON public.packaging_jobs
  FOR EACH ROW WHEN (NEW.status = 'deployed' AND OLD.status IS DISTINCT FROM NEW.status
    AND (NEW.packager_id IS NOT NULL OR NEW.callback_run_id IS NOT NULL) AND NEW.intune_app_id IS NOT NULL
    AND NEW.packager_policy_order IS NULL
    AND (NEW.package_config @> '{"localConfigurationRepair":true}') IS NOT TRUE)
  EXECUTE FUNCTION public.order_packager_policy();

CREATE OR REPLACE FUNCTION public.enqueue_direct_packager_policy()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  config jsonb := coalesce(NEW.package_config, '{}'::jsonb);
  revision text;
BEGIN
  -- A hosted callback must never acknowledge a terminal job without its
  -- deployment history. A failed insert rolls the transition back for replay.
  IF NEW.callback_run_id IS NOT NULL AND NEW.intune_app_id IS NOT NULL THEN
    INSERT INTO upload_history(id, packaging_job_id, user_id, winget_id, version, display_name,
                               publisher, intune_app_id, intune_app_url, intune_tenant_id, deployed_at)
    VALUES (NEW.id, NEW.id, NEW.user_id, NEW.winget_id, NEW.version, NEW.display_name,
            NEW.publisher, NEW.intune_app_id, NEW.intune_app_url, NEW.tenant_id, coalesce(NEW.completed_at, now()));
    RETURN NEW;
  END IF;
  -- Configuration retries operate on an existing upload. Do not replay an old
  -- cart policy over a user's newer policy choice.
  IF config @> '{"localConfigurationRepair":true}' THEN RETURN NEW; END IF;
  -- HTTP workers stamp their own recovery checkpoint in this write.
  IF NEW.packager_id IS NULL OR NEW.tenant_id IS NULL OR NEW.intune_app_id IS NULL
     OR config ? 'pendingPackagerPolicy' THEN RETURN NEW; END IF;
  -- A worker can exit after the job commits but before inserting the upload.
  -- Record this obligation separately from any cart policy choice.
  IF config->>'updateMode' = 'sameApp'
     OR (NEW.is_auto_update AND NOT (
       coalesce(config->>'updatePolicy' IN ('auto_update', 'ignore'), false)
       OR config @> '{"separateUpdateOnlyApp":true}' OR config @> '{"updateOnlyCompanion":true}'
     )) THEN
    revision := 'history';
  ELSE
    SELECT id::text || ':' || (to_jsonb(updated_at) #>> '{}') INTO revision
      FROM app_update_policies WHERE user_id = NEW.user_id AND tenant_id = NEW.tenant_id
        AND winget_id = NEW.winget_id FOR UPDATE;
  END IF;
  INSERT INTO direct_packager_policies(job_id, expected_policy)
    VALUES (NEW.id, coalesce(revision, 'absent')) ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

-- Run after automatic tracking, so the revision includes the success reset.
DROP TRIGGER IF EXISTS write_direct_packager_policy ON public.packaging_jobs;
CREATE TRIGGER write_direct_packager_policy AFTER UPDATE OF status ON public.packaging_jobs
  FOR EACH ROW WHEN (NEW.status = 'deployed' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.enqueue_direct_packager_policy();

-- A local upload can advance the other half of its split or later manual
-- deployments that observed the same revision. A settings save cannot.
CREATE OR REPLACE FUNCTION public.advance_direct_packager_pair()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp SET timezone = 'UTC' AS $$
DECLARE
  previous text := 'absent';
  revision text := NEW.id::text || ':' || (to_jsonb(NEW.updated_at) #>> '{}');
  upload_id text;
  writer uuid;
  checkpoint_id uuid;
  bookkeeping boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    previous := OLD.id::text || ':' || (to_jsonb(OLD.updated_at) #>> '{}');
  END IF;
  IF NEW.original_upload_history_id IS DISTINCT FROM OLD.original_upload_history_id THEN
    upload_id := NEW.original_upload_history_id::text;
  ELSIF NEW.deployment_config #>> '{updateOnlyCompanion,uploadHistoryId}' IS DISTINCT FROM
        OLD.deployment_config #>> '{updateOnlyCompanion,uploadHistoryId}' THEN
    upload_id := NEW.deployment_config #>> '{updateOnlyCompanion,uploadHistoryId}';
  ELSIF TG_OP = 'UPDATE' AND
      (NEW.last_auto_update_at IS DISTINCT FROM OLD.last_auto_update_at
        OR (pg_trigger_depth() > 1 AND NEW.active_update_history_id IS DISTINCT FROM OLD.active_update_history_id
          AND NEW.consecutive_failures IS NOT DISTINCT FROM OLD.consecutive_failures
          AND NEW.active_update_history_id IS NOT NULL)) AND
      (to_jsonb(NEW) - ARRAY['updated_at','last_auto_update_at','last_auto_update_version','active_update_history_id',
        'timed_out_history_id','paused_by_timeout']) =
      (to_jsonb(OLD) - ARRAY['updated_at','last_auto_update_at','last_auto_update_version','active_update_history_id',
        'timed_out_history_id','paused_by_timeout']) THEN
    -- Automatic admission and a companion retry claim have no user settings.
    bookkeeping := true;
  ELSIF TG_OP = 'UPDATE' AND pg_trigger_depth() = 1
      AND NEW.consecutive_failures = coalesce(OLD.consecutive_failures, 0) + 1
      AND (NEW.is_enabled IS NOT DISTINCT FROM OLD.is_enabled OR
        (OLD.is_enabled AND NOT NEW.is_enabled AND NEW.policy_type = 'auto_update' AND NEW.consecutive_failures >= 3))
      AND (to_jsonb(NEW) - ARRAY['updated_at','consecutive_failures','is_enabled','timed_out_history_id','paused_by_timeout']) =
          (to_jsonb(OLD) - ARRAY['updated_at','consecutive_failures','is_enabled','timed_out_history_id','paused_by_timeout']) THEN
    -- A failure before job creation has no tracking row to identify its writer.
    bookkeeping := true;
  ELSIF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 THEN
    -- A terminal result consumes the active attempt even on failure. A late
    -- success can also consume the matching timeout. Neither is a user edit.
    SELECT h.packaging_job_id INTO writer FROM auto_update_history h
    JOIN packaging_jobs j ON j.id = h.packaging_job_id
    WHERE h.policy_id = NEW.id AND NEW.active_update_history_id IS NULL
      AND j.is_auto_update AND j.auto_update_policy_id = NEW.id
      AND j.package_config->>'autoUpdateHistoryId' = h.id::text
      AND ((h.status = 'completed' AND j.status IN ('deployed', 'duplicate_skipped')
            AND h.id = coalesce(OLD.active_update_history_id, OLD.timed_out_history_id)
            AND NEW.timed_out_history_id IS NULL)
        OR (h.id = OLD.active_update_history_id AND
            ((h.status = 'failed' AND j.status IN ('failed', 'qa_failed'))
              OR (h.status = 'cancelled' AND j.status IN ('cancelled', 'duplicate_skipped')))));
  END IF;

  IF upload_id IS NOT NULL THEN
    -- Configuration repair reuses the deployed job and can clear its worker
    -- claim. The original upload and its pending direct revision still own
    -- the policy write, even if the configuration step hasn't finished.
    SELECT saved.id INTO writer FROM upload_history u
    JOIN packaging_jobs saved ON saved.id = u.packaging_job_id
    LEFT JOIN direct_packager_policies source ON source.job_id = saved.id
    WHERE u.id::text = upload_id
      AND (saved.status = 'deployed' OR (
        saved.package_config @> '{"localConfigurationRepair":true}' AND source.expected_policy = previous
        AND u.removed_at IS NULL AND u.intune_app_id = saved.intune_app_id
        AND u.user_id = saved.user_id AND u.intune_tenant_id = saved.tenant_id AND u.winget_id = saved.winget_id
      ))
      AND (source.expected_policy = previous OR
        (saved.package_config->>'pendingPackagerPolicy' ~ '^saving:[0-9]+:'
         AND (regexp_replace(saved.package_config->>'pendingPackagerPolicy', '^saving:[0-9]+:', '') = previous
           -- A first HTTP report may merge an upload into edited settings.
           -- Only advance siblings that observed those settings themselves.
           OR (saved.is_auto_update AND saved.auto_update_policy_id = NEW.id
             AND saved.packager_policy_order IS NOT NULL AND u.removed_at IS NULL
             AND u.intune_app_id = saved.intune_app_id AND u.user_id = NEW.user_id
             AND u.intune_tenant_id = NEW.tenant_id AND u.winget_id = NEW.winget_id
             AND split_part(saved.package_config->>'pendingPackagerPolicy', ':', 3) = NEW.id::text))));
  END IF;
  IF writer IS NULL AND NOT bookkeeping THEN RETURN NEW; END IF;

  -- Bookkeeping and verified automatic upload links do not supersede a manual
  -- choice. A changed revision from a real settings save still stops replay.
  FOR checkpoint_id IN
    SELECT sibling.id FROM packaging_jobs sibling
    LEFT JOIN packaging_jobs saved ON saved.id = writer AND saved.user_id = NEW.user_id
      AND saved.tenant_id = NEW.tenant_id AND saved.winget_id = NEW.winget_id
    WHERE sibling.user_id = NEW.user_id AND sibling.tenant_id = NEW.tenant_id AND sibling.winget_id = NEW.winget_id
      AND (bookkeeping OR saved.id IS NOT NULL)
      AND (sibling.package_config ? 'pendingPackagerPolicy' OR EXISTS (
        SELECT 1 FROM direct_packager_policies active WHERE active.job_id = sibling.id AND active.expected_policy = previous
      ))
      AND (sibling.status = 'deployed' OR (
        sibling.package_config @> '{"localConfigurationRepair":true}' AND EXISTS (
          SELECT 1 FROM direct_packager_policies pending
          JOIN upload_history u ON u.packaging_job_id = pending.job_id
          WHERE pending.job_id = sibling.id AND pending.expected_policy = previous
            AND u.removed_at IS NULL AND u.intune_app_id = sibling.intune_app_id
            AND u.user_id = sibling.user_id AND u.intune_tenant_id = sibling.tenant_id AND u.winget_id = sibling.winget_id
        )
      ))
      AND ((sibling.is_auto_update IS NOT TRUE AND
          (bookkeeping OR (saved.is_auto_update AND saved.auto_update_policy_id = NEW.id)))
        OR (upload_id IS NULL AND sibling.id = writer AND sibling.auto_update_policy_id = NEW.id)
        OR (upload_id IS NOT NULL AND sibling.packager_policy_order > saved.packager_policy_order
          AND saved.is_auto_update IS NOT TRUE AND (sibling.is_auto_update IS NOT TRUE
            OR (sibling.auto_update_policy_id = NEW.id AND (sibling.package_config @> '{"updateOnlyCompanion":true}') IS NOT TRUE)))
        OR ((upload_id IS NOT NULL OR (sibling.is_auto_update AND sibling.auto_update_policy_id = NEW.id)) AND EXISTS (
        SELECT 1 FROM (VALUES
          (sibling.package_config, saved.package_config, saved.id),
          (saved.package_config, sibling.package_config, sibling.id)
        ) AS pair(companion, standard, standard_id)
        WHERE pair.companion @> '{"updateOnlyCompanion":true}'
          AND NOT (pair.standard @> '{"updateOnlyCompanion":true}')
          AND (pair.companion->>'updateOnlyCompanionOf' = pair.standard_id::text
            -- Legacy automatic companions can lack the standard ID. Never
            -- infer a pair from a manual deployment or another version.
            OR (pair.companion->>'updateOnlyCompanionOf' IS NULL
              AND sibling.is_auto_update AND saved.is_auto_update
              AND sibling.auto_update_policy_id = NEW.id AND saved.auto_update_policy_id = NEW.id
              AND sibling.version = saved.version AND EXISTS (
                SELECT 1 FROM auto_update_history h WHERE h.policy_id = NEW.id
                  AND h.packaging_job_id = pair.standard_id AND h.to_version = sibling.version
              ))
            OR (pair.standard @> '{"separateUpdateOnlyApp":true}'
              AND pair.companion->>'updateOnlyCompanionOf' = pair.standard->>'splitStandardJobId'))
      )))
  LOOP
    UPDATE direct_packager_policies SET expected_policy = revision
      WHERE job_id = checkpoint_id AND expected_policy = previous;
    -- Keep the lease expiry. Its previous holder cannot clear the new revision.
    UPDATE packaging_jobs SET package_config = jsonb_set(package_config, '{pendingPackagerPolicy}',
      to_jsonb(coalesce(substring(package_config->>'pendingPackagerPolicy' FROM '^saving:[0-9]+:'), '') || revision))
    WHERE id = checkpoint_id AND status = 'deployed'
      AND regexp_replace(package_config->>'pendingPackagerPolicy', '^saving:[0-9]+:', '') = previous;
  END LOOP;
  -- Detect the writer using its incoming link first. Keep newer automatic
  -- content linked when this is an older deployment recovering its settings.
  IF TG_OP = 'UPDATE' AND NEW.original_upload_history_id IS DISTINCT FROM OLD.original_upload_history_id
     AND EXISTS (
       SELECT 1 FROM upload_history prior JOIN packaging_jobs newer ON newer.id = prior.packaging_job_id
       JOIN packaging_jobs older ON older.id = writer
       WHERE prior.id = OLD.original_upload_history_id AND prior.removed_at IS NULL
         AND newer.user_id = NEW.user_id AND newer.tenant_id = NEW.tenant_id AND newer.winget_id = NEW.winget_id
         AND ((newer.is_auto_update AND newer.auto_update_policy_id = NEW.id)
           OR (older.is_auto_update AND older.auto_update_policy_id = NEW.id))
         AND newer.packager_policy_order > older.packager_policy_order
     ) THEN
    NEW.original_upload_history_id := OLD.original_upload_history_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS advance_direct_packager_pair ON public.app_update_policies;
CREATE TRIGGER advance_direct_packager_pair AFTER INSERT
  ON public.app_update_policies FOR EACH ROW EXECUTE FUNCTION public.advance_direct_packager_pair();
-- PostgreSQL runs BEFORE triggers alphabetically. Capture updated_at after
-- update_app_update_policies_updated_at and before persisting the upload link.
DROP TRIGGER IF EXISTS zz_advance_packager_policy ON public.app_update_policies;
CREATE TRIGGER zz_advance_packager_policy BEFORE UPDATE OF original_upload_history_id, deployment_config,
  active_update_history_id, last_auto_update_at, consecutive_failures
  ON public.app_update_policies FOR EACH ROW EXECUTE FUNCTION public.advance_direct_packager_pair();
