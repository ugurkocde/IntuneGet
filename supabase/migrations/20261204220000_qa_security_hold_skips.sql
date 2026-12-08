-- Customer-initiated opt-in skip of a VirusTotal / reputation security hold.
-- Scoped strictly to one job, one tenant, one version, and one exact installer sha256.
-- Append-only audit log: never modifies global qa_installer_security_holds rows.
create table public.qa_security_hold_skips (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null unique,
  tenant_id text not null check (length(trim(tenant_id)) > 0),
  winget_id text not null check (length(trim(winget_id)) > 0),
  version text not null check (length(trim(version)) > 0),
  installer_sha256 text not null check (installer_sha256 ~ '^[a-f0-9]{64}$' and installer_sha256 <> repeat('0', 64)),
  actor_user_id text not null check (length(trim(actor_user_id)) > 0),
  actor_email text,
  malicious_verdicts integer check (malicious_verdicts is null or malicious_verdicts between 0 and 9999),
  suspicious_verdicts integer check (suspicious_verdicts is null or suspicious_verdicts between 0 and 9999),
  total_engines integer check (total_engines is null or total_engines between 0 and 9999),
  analyzed_at timestamptz,
  hold_reason text,
  skipped_at timestamptz not null default now()
);

create index idx_qa_security_hold_skips_tenant_skipped_at
  on public.qa_security_hold_skips (tenant_id, skipped_at desc);

alter table public.qa_security_hold_skips enable row level security;
revoke all on public.qa_security_hold_skips from public, anon, authenticated, service_role;
grant select, insert on public.qa_security_hold_skips to service_role;

create function public.reject_qa_security_hold_skip_mutation()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'Security hold skip audit records are immutable';
end;
$$;

create trigger protect_qa_security_hold_skip_rows
  before update or delete on public.qa_security_hold_skips
  for each row execute function public.reject_qa_security_hold_skip_mutation();

create trigger protect_qa_security_hold_skip_history
  before truncate on public.qa_security_hold_skips
  for each statement execute function public.reject_qa_security_hold_skip_mutation();
