-- ── Roles: owner (every location in the organisation), regional manager
--    (the locations the owner assigns), GM / location manager (one location).
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.managers'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%role%'
  loop
    execute format('alter table public.managers drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.managers add constraint managers_role_check
  check (role in ('owner', 'regional_manager', 'location_manager'));

-- Which locations each regional manager looks after. A regional with no
-- rows here still sees every location in their organisation (today's
-- behaviour) until the owner assigns them.
create table if not exists public.regional_locations (
  manager_id uuid not null references public.managers(id) on delete cascade,
  location_id uuid not null references public.locations(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (manager_id, location_id)
);
alter table public.regional_locations enable row level security;

-- ── "Which locations can I act for?" One answer, used by every rule. ──────
create or replace function public.my_location_ids()
returns setof uuid
language sql
security definer
set search_path = public
stable
as $$
  select l.id
  from locations l
  where lower(coalesce(auth.email(), '')) in ('sukhi.muker@gmail.com', 'sukhi@drsukhi.com')
     or exists (
       select 1 from managers m
       where (m.auth_user_id = auth.uid() or lower(m.email) = lower(auth.email()))
         and (
           m.location_id = l.id
           or (m.role = 'owner' and m.organisation_id is not null and m.organisation_id = l.organisation_id)
           or (m.role = 'regional_manager' and m.organisation_id is not null and m.organisation_id = l.organisation_id
               and (exists (select 1 from regional_locations r where r.manager_id = m.id and r.location_id = l.id)
                    or not exists (select 1 from regional_locations r where r.manager_id = m.id)))
         )
     );
$$;

-- Shifts at my locations (managers), and shifts I was paid on (staff).
create or replace function public.my_manager_shift_ids()
returns setof uuid
language sql security definer set search_path = public stable
as $$
  select s.id from shifts s where s.location_id in (select public.my_location_ids());
$$;

create or replace function public.my_paid_shift_ids()
returns setof uuid
language sql security definer set search_path = public stable
as $$
  select distinct a.shift_id
  from tip_allocations a
  join staff_members m on m.id = a.staff_id
  where lower(m.email) = lower(auth.email());
$$;

revoke all on function public.my_location_ids() from public, anon;
revoke all on function public.my_manager_shift_ids() from public, anon;
revoke all on function public.my_paid_shift_ids() from public, anon;
grant execute on function public.my_location_ids() to authenticated;
grant execute on function public.my_manager_shift_ids() to authenticated;
grant execute on function public.my_paid_shift_ids() to authenticated;

-- ── Close the open rules on the two money tables ──────────────────────────
do $$
declare p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('shifts', 'tip_allocations')
      and (qual = 'true' or with_check = 'true')
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- Shifts: managers of the location do everything; staff read shifts they were paid on.
drop policy if exists "Managers manage shifts at their locations" on public.shifts;
create policy "Managers manage shifts at their locations" on public.shifts
  for all to authenticated
  using (location_id in (select public.my_location_ids()))
  with check (location_id in (select public.my_location_ids()));

drop policy if exists "Staff read shifts they were paid on" on public.shifts;
create policy "Staff read shifts they were paid on" on public.shifts
  for select to authenticated
  using (id in (select public.my_paid_shift_ids()));

-- Payout lines: managers of the shift's location do everything.
-- (Staff keep the existing "Staff can read own tip allocations" rule.)
drop policy if exists "Managers manage payouts at their locations" on public.tip_allocations;
create policy "Managers manage payouts at their locations" on public.tip_allocations
  for all to authenticated
  using (shift_id in (select public.my_manager_shift_ids()))
  with check (shift_id in (select public.my_manager_shift_ids()));
