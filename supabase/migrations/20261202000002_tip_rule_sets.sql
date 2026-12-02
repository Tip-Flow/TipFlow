-- Tip-out rules, per location, with a start date so past nights keep the
-- rules they were calculated with. Only the tip-rules Edge Function reads
-- and writes this table (owners/regional managers save; GMs view only).
create table if not exists public.tip_rule_sets (
  id uuid primary key default gen_random_uuid(),
  location_id uuid not null references public.locations(id) on delete cascade,
  effective_from date not null,
  rules jsonb not null,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (location_id, effective_from)
);
alter table public.tip_rule_sets enable row level security;

-- The old Settings table could be edited by any signed-in user.
-- It's replaced by tip_rule_sets, so make it read-only.
drop policy if exists "Authenticated users can insert tip_out_rules" on public.tip_out_rules;
drop policy if exists "Authenticated users can update tip_out_rules" on public.tip_out_rules;
drop policy if exists "Authenticated users can delete tip_out_rules" on public.tip_out_rules;
