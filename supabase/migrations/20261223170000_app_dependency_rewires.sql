-- Persist the parent work in the same transaction that records the replacement.
CREATE TABLE public.app_dependency_rewires (
  replacement_job_id uuid NOT NULL REFERENCES public.packaging_jobs(id) ON DELETE CASCADE,
  parent_app_id text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT 'epoch',
  locked_parent text UNIQUE,
  PRIMARY KEY (replacement_job_id, parent_app_id)
);

CREATE INDEX app_dependency_rewires_due_idx
  ON public.app_dependency_rewires (available_at, replacement_job_id, parent_app_id);

ALTER TABLE public.app_dependency_rewires ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_dependency_rewires FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_dependency_rewires TO service_role;

CREATE FUNCTION public.enqueue_app_dependency_rewires()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.app_dependency_rewires (replacement_job_id, parent_app_id)
  SELECT NEW.id, parent.intune_app_id
  FROM public.packaging_jobs AS parent
  WHERE parent.tenant_id = NEW.tenant_id
    AND parent.status = 'deployed'
    AND parent.intune_app_id IS NOT NULL
    AND parent.intune_app_id <> NEW.intune_app_id
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(
        CASE WHEN pg_catalog.jsonb_typeof(parent.package_config->'relationships') = 'array'
          THEN parent.package_config->'relationships' ELSE '[]'::jsonb END
      ) AS relationship(edge)
      WHERE edge->>'relationshipType' = 'dependency'
        AND lower(edge->>'targetId') = lower(NEW.package_config->>'sourceIntuneAppId')
    )
  ON CONFLICT (replacement_job_id, parent_app_id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_app_dependency_rewires() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_app_dependency_rewires() TO service_role;

CREATE TRIGGER enqueue_app_dependency_rewires
AFTER UPDATE OF status ON public.packaging_jobs
FOR EACH ROW WHEN (
  OLD.status IS DISTINCT FROM 'deployed'
  AND NEW.status = 'deployed'
  AND NEW.is_auto_update
  AND NEW.tenant_id IS NOT NULL
  AND NEW.package_config->>'updateMode' IS DISTINCT FROM 'sameApp'
  AND lower(NEW.intune_app_id) <> lower(NEW.package_config->>'sourceIntuneAppId')
)
EXECUTE FUNCTION public.enqueue_app_dependency_rewires();
