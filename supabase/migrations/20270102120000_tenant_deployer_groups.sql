-- The Entra group an administrator chose for a tenant. Its members may deploy
-- to that tenant without holding an administrator role themselves.
create table if not exists public.tenant_deployer_groups (
  tenant_id text primary key check (tenant_id = lower(tenant_id)),
  group_id uuid not null,
  group_name text not null,
  updated_by_user_id text not null,
  updated_by_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.tenant_deployer_groups enable row level security;
revoke all on public.tenant_deployer_groups from public, anon, authenticated;
grant select, insert, update, delete on public.tenant_deployer_groups to service_role;
