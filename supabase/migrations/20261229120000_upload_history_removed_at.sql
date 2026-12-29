set lock_timeout = '5s';

alter table public.upload_history
  add column if not exists removed_at timestamptz;

comment on column public.upload_history.removed_at is
  'Set when the owner stopped tracking this app in IntuneGet. The app in Intune is unchanged.';

reset lock_timeout;
notify pgrst, 'reload schema';
