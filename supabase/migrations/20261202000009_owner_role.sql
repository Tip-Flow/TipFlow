-- One definition of "which locations can this person act for", usable by the
-- server (by email + user id) and by the database rules (for the caller).
create or replace function public.location_ids_for(p_email text, p_uid uuid)
returns setof uuid
language sql
security definer
set search_path = public
stable
as $$
  select l.id
  from locations l
  where lower(coalesce(p_email, '')) in ('sukhi.muker@gmail.com', 'sukhi@drsukhi.com')
     or exists (
       select 1 from managers m
       where (m.auth_user_id = p_uid or lower(m.email) = lower(p_email))
         and (
           m.location_id = l.id
           or (m.role = 'owner' and m.organisation_id is not null and m.organisation_id = l.organisation_id)
           or (m.role = 'regional_manager' and m.organisation_id is not null and m.organisation_id = l.organisation_id
               and (exists (select 1 from regional_locations r where r.manager_id = m.id and r.location_id = l.id)
                    or not exists (select 1 from regional_locations r where r.manager_id = m.id)))
         )
     );
$$;
revoke all on function public.location_ids_for(text, uuid) from public, anon, authenticated;
grant execute on function public.location_ids_for(text, uuid) to service_role;

create or replace function public.my_location_ids()
returns setof uuid language sql security definer set search_path = public stable as $$
  select public.location_ids_for(auth.email(), auth.uid());
$$;

-- Organisations I own.
create or replace function public.my_owner_org_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select distinct m.organisation_id from managers m
  where (m.auth_user_id = auth.uid() or lower(m.email) = lower(auth.email()))
    and m.role = 'owner' and m.organisation_id is not null;
$$;
revoke all on function public.my_owner_org_ids() from public, anon;
grant execute on function public.my_owner_org_ids() to authenticated;

-- Managers and locations in organisations I own (definer functions, so
-- these rules never depend on other tables' rules).
create or replace function public.my_owned_manager_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select m.id from managers m where m.organisation_id in (select public.my_owner_org_ids());
$$;
create or replace function public.my_owned_location_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select l.id from locations l where l.organisation_id in (select public.my_owner_org_ids());
$$;
create or replace function public.my_manager_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select m.id from managers m where m.auth_user_id = auth.uid() or lower(m.email) = lower(auth.email());
$$;
revoke all on function public.my_owned_manager_ids() from public, anon;
revoke all on function public.my_owned_location_ids() from public, anon;
revoke all on function public.my_manager_ids() from public, anon;
grant execute on function public.my_owned_manager_ids() to authenticated;
grant execute on function public.my_owned_location_ids() to authenticated;
grant execute on function public.my_manager_ids() to authenticated;

-- Store assignments: the owner manages them; a regional can see their own.
drop policy if exists "Owners manage store assignments" on public.regional_locations;
create policy "Owners manage store assignments" on public.regional_locations for all to authenticated
  using (public.is_mise_admin()
         or (manager_id in (select public.my_owned_manager_ids()) and location_id in (select public.my_owned_location_ids())))
  with check (public.is_mise_admin()
         or (manager_id in (select public.my_owned_manager_ids()) and location_id in (select public.my_owned_location_ids())));

drop policy if exists "Regionals read their store assignments" on public.regional_locations;
create policy "Regionals read their store assignments" on public.regional_locations for select to authenticated
  using (manager_id in (select public.my_manager_ids()));

-- Canteen's owner login (it already saw every location as a regional).
update public.managers set role = 'owner' where lower(email) = 'regional@canteen.ca';
