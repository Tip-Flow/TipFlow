-- Staff can't read the locations table (it holds settings that are not theirs),
-- so the staff app showed "Your Location". This returns ONLY the name of the
-- signed-in staff member's own location, and nothing else.
create or replace function public.current_staff_location_name()
returns text
language sql
security definer
set search_path = public
stable
as $$
  select l.name
  from staff_members s
  join locations l on l.id = s.location_id
  where lower(s.email) = lower(auth.email())
  limit 1
$$;

revoke all on function public.current_staff_location_name() from public;
grant execute on function public.current_staff_location_name() to authenticated;
