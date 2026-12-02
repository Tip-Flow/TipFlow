-- staff_members holds each person's linked bank (zumrails_user_id), so only
-- managers of the location may update it. Staff keep "Staff can read own
-- record"; bank linking goes through the server, which these rules don't affect.
drop policy if exists "Users can read own org staff" on public.staff_members;
drop policy if exists "Users can update own org staff" on public.staff_members;

drop policy if exists "Managers read staff at their locations" on public.staff_members;
create policy "Managers read staff at their locations" on public.staff_members for select to authenticated
  using (location_id in (select public.my_location_ids()));

drop policy if exists "Managers update staff at their locations" on public.staff_members;
create policy "Managers update staff at their locations" on public.staff_members for update to authenticated
  using (location_id in (select public.my_location_ids()))
  with check (location_id in (select public.my_location_ids()));
