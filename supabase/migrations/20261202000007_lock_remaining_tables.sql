-- Step B: replace the remaining "anyone logged in" rules with ones scoped
-- to the locations / organisation the person actually works for.

create or replace function public.is_mise_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select lower(coalesce(auth.email(), '')) in ('sukhi.muker@gmail.com', 'sukhi@drsukhi.com');
$$;

-- Organisations I belong to (any manager role) …
create or replace function public.my_org_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select distinct m.organisation_id from managers m
  where (m.auth_user_id = auth.uid() or lower(m.email) = lower(auth.email()))
    and m.organisation_id is not null;
$$;

-- … and the ones I run (owner or regional manager).
create or replace function public.my_admin_org_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select distinct m.organisation_id from managers m
  where (m.auth_user_id = auth.uid() or lower(m.email) = lower(auth.email()))
    and m.role in ('owner', 'regional_manager')
    and m.organisation_id is not null;
$$;

create or replace function public.my_house_pool_payout_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select p.id from house_pool_payouts p where p.location_id in (select public.my_location_ids());
$$;

create or replace function public.my_location_staff_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select s.id from staff_members s where s.location_id in (select public.my_location_ids());
$$;

revoke all on function public.is_mise_admin() from public, anon;
revoke all on function public.my_org_ids() from public, anon;
revoke all on function public.my_admin_org_ids() from public, anon;
revoke all on function public.my_house_pool_payout_ids() from public, anon;
revoke all on function public.my_location_staff_ids() from public, anon;
grant execute on function public.is_mise_admin() to authenticated;
grant execute on function public.my_org_ids() to authenticated;
grant execute on function public.my_admin_org_ids() to authenticated;
grant execute on function public.my_house_pool_payout_ids() to authenticated;
grant execute on function public.my_location_staff_ids() to authenticated;

-- Remove every remaining "anyone logged in" rule on these tables.
do $$
declare p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('house_pool_allocations', 'house_pool_payouts', 'house_pool_roles', 'locations',
                        'organisation_settings', 'organisations', 'points_change_requests',
                        'regional_managers', 'shift_goals', 'staff_badges', 'tip_out_rules')
      and (qual = 'true' or with_check = 'true')
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- Location-scoped tables: managers of the location.
drop policy if exists "Managers manage house pool payouts" on public.house_pool_payouts;
create policy "Managers manage house pool payouts" on public.house_pool_payouts for all to authenticated
  using (location_id in (select public.my_location_ids()))
  with check (location_id in (select public.my_location_ids()));

drop policy if exists "Managers manage house pool roles" on public.house_pool_roles;
create policy "Managers manage house pool roles" on public.house_pool_roles for all to authenticated
  using (location_id in (select public.my_location_ids()))
  with check (location_id in (select public.my_location_ids()));

drop policy if exists "Managers manage house pool allocations" on public.house_pool_allocations;
create policy "Managers manage house pool allocations" on public.house_pool_allocations for all to authenticated
  using (house_pool_payout_id in (select public.my_house_pool_payout_ids()))
  with check (house_pool_payout_id in (select public.my_house_pool_payout_ids()));

drop policy if exists "Managers manage points change requests" on public.points_change_requests;
create policy "Managers manage points change requests" on public.points_change_requests for all to authenticated
  using (location_id in (select public.my_location_ids()))
  with check (location_id in (select public.my_location_ids()));

drop policy if exists "Managers manage shift goals" on public.shift_goals;
create policy "Managers manage shift goals" on public.shift_goals for all to authenticated
  using (location_id in (select public.my_location_ids()))
  with check (location_id in (select public.my_location_ids()));

drop policy if exists "Managers manage staff badges" on public.staff_badges;
create policy "Managers manage staff badges" on public.staff_badges for all to authenticated
  using (staff_id in (select public.my_location_staff_ids()))
  with check (staff_id in (select public.my_location_staff_ids()));

drop policy if exists "Managers read old tip out rules" on public.tip_out_rules;
create policy "Managers read old tip out rules" on public.tip_out_rules for select to authenticated
  using (location_id in (select public.my_location_ids()));

-- Organisations: members read; owners/regionals update; only Mise admin creates.
drop policy if exists "Members read their organisation" on public.organisations;
create policy "Members read their organisation" on public.organisations for select to authenticated
  using (public.is_mise_admin() or id in (select public.my_org_ids()));

drop policy if exists "Owners and regionals update their organisation" on public.organisations;
create policy "Owners and regionals update their organisation" on public.organisations for update to authenticated
  using (public.is_mise_admin() or id in (select public.my_admin_org_ids()))
  with check (public.is_mise_admin() or id in (select public.my_admin_org_ids()));

drop policy if exists "Mise admin creates organisations" on public.organisations;
create policy "Mise admin creates organisations" on public.organisations for insert to authenticated
  with check (public.is_mise_admin());

drop policy if exists "Owners and regionals manage organisation settings" on public.organisation_settings;
create policy "Owners and regionals manage organisation settings" on public.organisation_settings for all to authenticated
  using (public.is_mise_admin() or organisation_id in (select public.my_admin_org_ids()))
  with check (public.is_mise_admin() or organisation_id in (select public.my_admin_org_ids()));

-- New locations: admin, or an owner/regional adding one to their own organisation.
drop policy if exists "Owners and regionals add locations" on public.locations;
create policy "Owners and regionals add locations" on public.locations for insert to authenticated
  with check (public.is_mise_admin() or organisation_id in (select public.my_admin_org_ids()));

-- regional_managers (an old, unused table) is now server-only: no rules.
