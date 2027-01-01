-- One owner per policy, including retries of the same version. This is a
-- checkpoint, not a second FK path between policies and history in PostgREST.
ALTER TABLE public.app_update_policies ADD COLUMN IF NOT EXISTS active_update_history_id uuid;

-- A timeout may be overturned by the worker that still owns the job.
-- Expire its counter ownership on a subsequent settings save, even an
-- explicit disable of an already paused policy in the same transaction.
ALTER TABLE public.app_update_policies
  ADD COLUMN IF NOT EXISTS timed_out_history_id uuid,
  ADD COLUMN IF NOT EXISTS paused_by_timeout boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.expire_auto_update_timeout()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  -- The other half of this same attempt may finish while the standard
  -- worker is still reporting its result. Only exempt a new, verified
  -- companion link with no other changes to the policy.
  IF NEW.deployment_config #>> '{updateOnlyCompanion,uploadHistoryId}' IS DISTINCT FROM
       OLD.deployment_config #>> '{updateOnlyCompanion,uploadHistoryId}'
     AND (to_jsonb(NEW) - 'updated_at' #- '{deployment_config,updateOnlyCompanion}') =
         (to_jsonb(OLD) - 'updated_at' #- '{deployment_config,updateOnlyCompanion}')
     AND EXISTS (
       SELECT 1 FROM auto_update_history h
       JOIN packaging_jobs child ON child.auto_update_policy_id = h.policy_id AND child.version = h.to_version
         AND child.package_config->>'updateOnlyCompanionOf' = h.packaging_job_id::text
       JOIN upload_history u ON u.packaging_job_id = child.id AND u.intune_app_id = child.intune_app_id
       WHERE h.id = OLD.timed_out_history_id AND h.policy_id = OLD.id AND h.status = 'failed'
         AND child.user_id = OLD.user_id AND child.tenant_id = OLD.tenant_id AND child.winget_id = OLD.winget_id
         AND child.is_auto_update AND child.status = 'deployed' AND child.package_config @> '{"updateOnlyCompanion":true}'
         AND u.id::text = NEW.deployment_config #>> '{updateOnlyCompanion,uploadHistoryId}'
         AND child.intune_app_id = NEW.deployment_config #>> '{updateOnlyCompanion,currentIntuneAppId}'
     ) THEN
    RETURN NEW;
  END IF;
  NEW.timed_out_history_id := NULL;
  NEW.paused_by_timeout := false;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS expire_auto_update_timeout ON public.app_update_policies;
CREATE TRIGGER expire_auto_update_timeout BEFORE UPDATE ON public.app_update_policies
  FOR EACH ROW WHEN (OLD.timed_out_history_id IS NOT NULL AND NEW.timed_out_history_id = OLD.timed_out_history_id)
  EXECUTE FUNCTION public.expire_auto_update_timeout();

CREATE OR REPLACE FUNCTION public.track_automatic_packaging_job()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  policy app_update_policies%ROWTYPE;
  attempt auto_update_history%ROWTYPE;
  succeeded boolean := NEW.status IN ('deployed', 'duplicate_skipped');
  late_success boolean := false;
  preserve_version boolean;
  failures integer;
  pause boolean;
BEGIN
  IF NEW.is_auto_update IS NOT TRUE OR NEW.auto_update_policy_id IS NULL
     OR NEW.package_config @> '{"localConfigurationRepair":true}'
     OR NEW.package_config->'updateOnlyCompanion' = 'true'::jsonb
     OR NEW.package_config->>'autoUpdateHistoryId' IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO policy FROM app_update_policies
    WHERE id = NEW.auto_update_policy_id AND user_id = NEW.user_id
      AND tenant_id = NEW.tenant_id AND winget_id = NEW.winget_id FOR UPDATE;
  -- A new scheduler supplies its snapshot. Compare it while holding the policy
  -- lock, before transferring history ownership. Legacy writers and terminal
  -- reconciliation do not carry a revision and keep their original behavior.
  IF TG_OP = 'INSERT' AND NEW.package_config ? 'autoUpdatePolicyRevision' THEN
    IF policy.id IS NULL OR policy.updated_at IS DISTINCT FROM
        (NEW.package_config->>'autoUpdatePolicyRevision')::timestamptz THEN
      RAISE EXCEPTION 'Update policy changed before dispatch' USING ERRCODE = 'IG001';
    END IF;
    IF EXISTS (
      SELECT 1 FROM packaging_jobs other
      WHERE other.auto_update_policy_id = policy.id AND other.id <> NEW.id AND other.version = NEW.version
        AND other.user_id = policy.user_id AND other.tenant_id = policy.tenant_id
        AND other.archived_at IS NULL AND other.cancelled_at IS NULL
        AND other.status IN ('blocked_upstream','awaiting_qa','queued','packaging','uploading')
    ) THEN
      RAISE EXCEPTION 'An update is already active' USING ERRCODE = 'IG002';
    END IF;
  END IF;
  IF policy.id IS NULL THEN RETURN NEW; END IF;

  IF TG_OP = 'UPDATE' AND NEW.status = 'deployed' AND OLD.status = 'failed'
     AND OLD.packager_id IS NOT NULL AND NEW.packager_id = OLD.packager_id
     AND NEW.intune_app_id IS NOT NULL AND (OLD.intune_app_id IS NULL OR OLD.intune_app_id = NEW.intune_app_id)
     AND OLD.github_run_id IS NULL AND OLD.callback_run_id IS NULL THEN
    -- staleJobFailurePatch preserves existing codes for local workers.
    late_success := OLD.error_message LIKE 'Job timed out after % minutes without progress.%'
      OR OLD.error_code IN ('WORKFLOW_START_UNCONFIRMED', 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT',
                            'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT');
  END IF;

  SELECT * INTO attempt FROM auto_update_history
    WHERE policy_id = policy.id AND id::text = NEW.package_config->>'autoUpdateHistoryId'
      AND to_version = NEW.version
      AND (status IN ('pending', 'packaging', 'deploying') OR
        (late_success AND status = 'failed' AND packaging_job_id = NEW.id AND error_message = OLD.error_message))
      AND (packaging_job_id IS NULL OR packaging_job_id = NEW.id) FOR UPDATE;
  IF NOT FOUND THEN
    IF TG_OP = 'INSERT' AND NEW.package_config ? 'autoUpdatePolicyRevision' THEN
      RAISE EXCEPTION 'Update history changed before dispatch' USING ERRCODE = 'IG001';
    END IF;
    RETURN NEW;
  END IF;

  -- The QA guard retires redundant waiting jobs without contacting Intune.
  -- A real duplicate callback links the app and counts as a successful result.
  IF TG_OP = 'UPDATE' AND NEW.status = 'duplicate_skipped' AND NEW.intune_app_id IS NULL
     AND OLD.status IN ('awaiting_qa', 'blocked_upstream') THEN
    UPDATE auto_update_history SET status = 'cancelled', completed_at = coalesce(NEW.completed_at, now())
      WHERE id = attempt.id;
    -- The waiting copy may have taken ownership from a still-running job.
    -- Restore only a live attempt whose terminal callback can claim its history.
    UPDATE app_update_policies SET active_update_history_id = (
      SELECT h.id FROM auto_update_history h
      JOIN packaging_jobs j ON j.id = h.packaging_job_id
      WHERE h.policy_id = policy.id AND h.to_version = NEW.version
        AND h.status IN ('pending', 'packaging', 'deploying') AND h.completed_at IS NULL
        AND j.is_auto_update AND j.auto_update_policy_id = policy.id AND j.version = NEW.version
        AND j.user_id = policy.user_id AND j.tenant_id = policy.tenant_id AND j.winget_id = policy.winget_id
        AND j.status IN ('queued', 'packaging', 'uploading', 'awaiting_qa', 'blocked_upstream')
        AND j.completed_at IS NULL AND j.archived_at IS NULL AND j.cancelled_at IS NULL
        AND j.package_config->>'autoUpdateHistoryId' = h.id::text
        AND j.package_config->'updateOnlyCompanion' IS DISTINCT FROM 'true'::jsonb
        AND j.package_config->'localConfigurationRepair' IS DISTINCT FROM 'true'::jsonb
      ORDER BY h.triggered_at DESC NULLS LAST, h.id DESC LIMIT 1
    ) WHERE id = policy.id AND active_update_history_id = attempt.id AND last_auto_update_version = NEW.version;
    RETURN NEW;
  END IF;

  IF attempt.status = 'failed' THEN
    UPDATE auto_update_history SET status = 'completed', completed_at = coalesce(NEW.completed_at, now()),
      error_message = NULL WHERE id = attempt.id;
    -- The expiration trigger also consumes this checkpoint on success.
    UPDATE app_update_policies SET consecutive_failures = 0, last_auto_update_version = NEW.version,
      is_enabled = CASE WHEN paused_by_timeout THEN true ELSE is_enabled END, updated_at = now()
      WHERE id = policy.id AND timed_out_history_id = attempt.id AND active_update_history_id IS NULL;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    UPDATE auto_update_history SET packaging_job_id = NEW.id,
      status = CASE WHEN NEW.status = 'queued' THEN 'packaging' ELSE 'pending' END
      WHERE id = attempt.id;
    UPDATE app_update_policies SET active_update_history_id = attempt.id,
      last_auto_update_at = now(), last_auto_update_version = NEW.version, updated_at = now()
      WHERE id = policy.id;
    policy.active_update_history_id := attempt.id;
    policy.last_auto_update_version := NEW.version;
  END IF;

  IF NOT succeeded AND NEW.status NOT IN ('failed', 'qa_failed', 'cancelled') THEN RETURN NEW; END IF;
  UPDATE auto_update_history SET packaging_job_id = NEW.id,
    status = CASE WHEN succeeded THEN 'completed' WHEN NEW.status = 'cancelled' THEN 'cancelled' ELSE 'failed' END,
    completed_at = coalesce(NEW.completed_at, now()),
    error_message = CASE WHEN succeeded THEN attempt.error_message
      ELSE coalesce(nullif(NEW.error_message, ''), 'Job ' || NEW.status) END
    WHERE id = attempt.id;

  IF policy.active_update_history_id IS DISTINCT FROM attempt.id
     OR policy.last_auto_update_version IS DISTINCT FROM NEW.version THEN RETURN NEW; END IF;

  preserve_version := succeeded OR coalesce(NEW.error_code = 'WORKFLOW_RESULT_UNKNOWN', false) OR (
    (coalesce(NEW.error_code IN ('WORKFLOW_DISPATCH_UNCONFIRMED', 'WORKFLOW_DISPATCH_UNRECONCILED'), false)
      OR NEW.error_details->>'workflow_dispatch_unconfirmed_at' IS NOT NULL)
    AND NEW.github_run_id IS NULL AND NEW.callback_run_id IS NULL);
  failures := coalesce(policy.consecutive_failures, 0);
  IF succeeded THEN
    failures := 0;
  ELSIF (NEW.status = 'failed' AND NEW.error_code = 'QA_SUPERSEDED_BY_NEWER_VERSION')
      OR (NEW.status = 'cancelled' AND NEW.error_code IN ('UPDATE_SOURCE_REMOVED', 'UPDATE_SOURCE_UNVERIFIED')) THEN
    -- No deployment was attempted.
    NULL;
  ELSE
    failures := failures + 1;
  END IF;
  -- Keep in sync with DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures.
  pause := policy.policy_type = 'auto_update' AND policy.is_enabled AND failures >= 3
    AND failures > coalesce(policy.consecutive_failures, 0);
  UPDATE app_update_policies SET active_update_history_id = NULL,
    timed_out_history_id = CASE WHEN NEW.status = 'failed' AND NEW.packager_id IS NOT NULL THEN attempt.id END,
    paused_by_timeout = NEW.status = 'failed' AND NEW.packager_id IS NOT NULL AND coalesce(pause, false),
    last_auto_update_version = CASE WHEN preserve_version THEN NEW.version END,
    consecutive_failures = failures, is_enabled = CASE WHEN pause THEN false ELSE is_enabled END,
    updated_at = now() WHERE id = policy.id;

  IF pause AND to_regclass('public.user_notifications') IS NOT NULL THEN
    BEGIN
      INSERT INTO user_notifications(user_id, user_email, type, title, message, data)
        SELECT policy.user_id, email, 'update_available',
          left('Automatic updates paused: ' || policy.winget_id, 200),
          left(coalesce(nullif(NEW.error_message, ''), 'Automatic updates paused after ' || failures ||
            ' failed attempts. Resume them from Updates when ready.'), 1000),
          jsonb_build_object('kind', 'auto_update_paused', 'policy_id', policy.id,
            'winget_id', policy.winget_id, 'tenant_id', policy.tenant_id, 'failures', failures)
        FROM user_profiles WHERE id = policy.user_id AND nullif(email, '') IS NOT NULL;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Optional update pause notice failed (%)', SQLSTATE;
    END;
  END IF;
  RETURN NEW;
END;
$$;

-- Repair a legacy partial write only when the policy still holds the exact
-- failed version, has not been edited since, and the previous cleanup would
-- have cleared the marker. Never infer a missed count for uncertain dispatch.
WITH latest AS (
  SELECT DISTINCT ON (policy_id) id, policy_id, packaging_job_id, status, to_version, completed_at
  FROM public.auto_update_history ORDER BY policy_id, triggered_at DESC, id DESC
)
UPDATE public.auto_update_history h SET status = 'packaging'
FROM latest l JOIN public.app_update_policies p ON p.id = l.policy_id
  JOIN public.packaging_jobs j ON j.id = l.packaging_job_id AND j.auto_update_policy_id = p.id
WHERE h.id = l.id AND l.status IN ('failed','cancelled') AND j.status IN ('failed','cancelled','qa_failed')
  AND p.last_auto_update_version = l.to_version AND p.updated_at <= l.completed_at
  AND j.is_auto_update AND j.package_config->>'autoUpdateHistoryId' = l.id::text
  AND j.version = l.to_version AND j.user_id = p.user_id AND j.tenant_id = p.tenant_id AND j.winget_id = p.winget_id
  AND j.package_config->'updateOnlyCompanion' IS DISTINCT FROM 'true'::jsonb
  AND coalesce(j.error_code, '') NOT IN ('WORKFLOW_DISPATCH_UNCONFIRMED','WORKFLOW_DISPATCH_UNRECONCILED','WORKFLOW_RESULT_UNKNOWN')
  AND j.error_details->>'workflow_dispatch_unconfirmed_at' IS NULL;

-- Jobs already admitted by the old scheduler have no owner checkpoint.
-- Only a still-marked newest attempt can own the policy.
WITH latest AS (
  SELECT DISTINCT ON (policy_id) policy_id, id, to_version, status
  FROM public.auto_update_history ORDER BY policy_id, triggered_at DESC, id DESC
)
UPDATE public.app_update_policies p SET active_update_history_id = latest.id
FROM latest WHERE p.id = latest.policy_id AND p.active_update_history_id IS NULL
  AND latest.status IN ('pending','packaging','deploying') AND p.last_auto_update_version = latest.to_version;

DROP TRIGGER IF EXISTS track_automatic_packaging_job ON public.packaging_jobs;
CREATE TRIGGER track_automatic_packaging_job AFTER INSERT OR UPDATE OF status ON public.packaging_jobs
  FOR EACH ROW WHEN (NEW.is_auto_update AND (NEW.status IN
    ('deployed','duplicate_skipped','failed','cancelled','qa_failed','queued','awaiting_qa')))
  EXECUTE FUNCTION public.track_automatic_packaging_job();

-- Replay missed terminal transitions without reopening already counted history.
UPDATE public.packaging_jobs j SET status = j.status FROM public.auto_update_history h
WHERE j.is_auto_update AND j.id = h.packaging_job_id AND h.policy_id = j.auto_update_policy_id
  AND h.status IN ('pending','packaging','deploying')
  AND j.status IN ('deployed','duplicate_skipped','failed','cancelled','qa_failed');
