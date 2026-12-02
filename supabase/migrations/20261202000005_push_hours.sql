-- Push hours for every night, not just the latest one. Filled by the
-- nightly sync and by Refresh from Push in Calculate. Function-only access.
create table if not exists public.push_hours (
  location_id uuid not null references public.locations(id) on delete cascade,
  business_date date not null,
  employees jsonb not null,           -- [{ employee_name, staff_member_id, hours, position_name }]
  synced_at timestamptz not null default now(),
  primary key (location_id, business_date)
);
alter table public.push_hours enable row level security;

-- The nightly sync proves it's the scheduler with a secret kept in Vault.
-- Only the server (service role) may ask; the secret itself is never returned.
create or replace function public.check_cron_secret(p_secret text)
returns boolean
language sql
security definer
set search_path = public, vault
stable
as $$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'mise_cron_secret' and decrypted_secret = p_secret
  );
$$;
revoke all on function public.check_cron_secret(text) from public, anon, authenticated;
grant execute on function public.check_cron_secret(text) to service_role;
