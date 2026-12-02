-- Locations: you see and update the restaurants you can act for (GM: theirs;
-- regional: assigned; owner: all of theirs). Only owners add restaurants.
do $$
declare p record;
begin
  for p in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'locations' and cmd in ('SELECT', 'UPDATE', 'INSERT')
  loop
    execute format('drop policy %I on public.locations', p.policyname);
  end loop;
end $$;

create policy "People see the locations they work for" on public.locations for select to authenticated
  using (id in (select public.my_location_ids()));

create policy "Managers update the locations they work for" on public.locations for update to authenticated
  using (id in (select public.my_location_ids()))
  with check (id in (select public.my_location_ids()));

create policy "Owners add locations to their organisation" on public.locations for insert to authenticated
  with check (public.is_mise_admin() or organisation_id in (select public.my_owner_org_ids()));
