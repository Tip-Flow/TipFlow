-- Server-side payout checks.
-- 1. verify_shift_payouts(): before any money moves, compare each unpaid,
--    undecided payout with the confirmed end-of-night report and Push hours.
--    Anything not backed by them is held for owner/regional approval.
--    Run it with p_apply = false for a dry run (changes nothing).
-- 2. A tighter guard on tip_allocations: from the app, nobody can mark a
--    payout paid, touch its payment reference, change or delete a paid one,
--    and changing an approved payout's figures puts it back on hold.

create or replace function public.verify_shift_payouts(p_shift_id uuid, p_apply boolean default false)
returns table (allocation_id uuid, staff_name text, amount_cents bigint, reasons text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_loc uuid;
  v_date date;
  v_report uuid;
  v_report_tips bigint := 0;
  v_push jsonb;
  v_total bigint := 0;
  v_count int := 0;
  v_over boolean := false;
begin
  select s.location_id, s.date into v_loc, v_date from shifts s where s.id = p_shift_id;
  if v_loc is null then return; end if;

  select r.id into v_report from pos_reports r
   where r.location_id = v_loc and r.business_date = v_date and r.status = 'confirmed'
   limit 1;
  if v_report is not null then
    select coalesce(sum(coalesce(l.card_tips_cents, 0) + coalesce(l.cash_tips_cents, 0)), 0)
      into v_report_tips from pos_report_lines l where l.report_id = v_report;
  end if;

  select p.employees into v_push from push_hours p
   where p.location_id = v_loc and p.business_date = v_date;

  select coalesce(sum(greatest(0, round(a.calculated_amount))), 0), count(*)
    into v_total, v_count
    from tip_allocations a
   where a.shift_id = p_shift_id and coalesce(a.approval_status, '') <> 'declined';
  v_over := v_report is not null and v_total > v_report_tips + v_count;

  create temp table if not exists _mise_chk (chk_id uuid, chk_why text[]) on commit drop;
  truncate _mise_chk;

  insert into _mise_chk (chk_id, chk_why)
  with sales as (
    select l.staff_member_id as sid, sum(l.net_sales_cents)::bigint as cents
      from pos_report_lines l
     where l.report_id = v_report and l.staff_member_id is not null
     group by 1
  ), ph as (
    select (e->>'staff_member_id')::uuid as sid, sum((e->>'hours')::numeric) as hours
      from jsonb_array_elements(coalesce(v_push, '[]'::jsonb)) e
     where coalesce(e->>'staff_member_id', '') <> ''
     group by 1
  )
  select a.id, array_remove(array[
    case when v_report is null
      then 'No confirmed end-of-night report for this date' end,
    case when v_report is not null and v_over
      then format('Payouts add up to $%s, more than the $%s in tips on the report',
                  to_char(v_total / 100.0, 'FM9999990.00'), to_char(v_report_tips / 100.0, 'FM9999990.00')) end,
    case when v_report is not null and coalesce(a.role_weight, 0) > 0 and sl.cents is null
      then 'Not on the end-of-night report' end,
    case when v_report is not null and coalesce(a.role_weight, 0) > 0 and sl.cents is not null
              and abs(coalesce(a.server_sales, 0) - sl.cents) > 1
      then format('Sales $%s don''t match the report''s $%s',
                  to_char(coalesce(a.server_sales, 0) / 100.0, 'FM9999990.00'), to_char(sl.cents / 100.0, 'FM9999990.00')) end,
    case when v_report is not null and coalesce(a.role_weight, 0) = 0 and coalesce(a.hours_worked, 0) > 0 and v_push is null
      then 'No Push hours for this date' end,
    case when v_report is not null and coalesce(a.role_weight, 0) = 0 and coalesce(a.hours_worked, 0) > 0
              and v_push is not null and ph.hours is null
      then 'Hours not in Push' end,
    case when v_report is not null and coalesce(a.role_weight, 0) = 0 and ph.hours is not null
              and coalesce(a.hours_worked, 0) > ph.hours + 0.05
      then format('%sh is more than the %sh in Push', a.hours_worked, ph.hours) end
  ], null)
    from tip_allocations a
    left join sales sl on sl.sid = a.staff_id
    left join ph on ph.sid = a.staff_id
   where a.shift_id = p_shift_id
     and a.paid_at is null
     and a.approval_status is null
     and round(a.calculated_amount) > 0;

  delete from _mise_chk where cardinality(chk_why) = 0;

  if p_apply then
    update tip_allocations a
       set approval_status = 'pending',
           approval_note = 'Flagged by Mise: ' || array_to_string(c.chk_why, '; ') || '.'
      from _mise_chk c
     where a.id = c.chk_id and a.paid_at is null and a.approval_status is null;
  end if;

  return query
    select c.chk_id, sm.name::text, round(a.calculated_amount)::bigint, array_to_string(c.chk_why, '; ')
      from _mise_chk c
      join tip_allocations a on a.id = c.chk_id
      left join staff_members sm on sm.id = a.staff_id;
end;
$$;

revoke all on function public.verify_shift_payouts(uuid, boolean) from public, anon, authenticated;
grant execute on function public.verify_shift_payouts(uuid, boolean) to service_role;

-- The guard, tightened. The server (service role) and database owner may do anything.
create or replace function public.guard_payout_approval()
returns trigger
language plpgsql
as $$
declare
  v_server boolean := current_user in ('postgres', 'supabase_admin', 'service_role')
                      or coalesce(auth.role(), '') = 'service_role';
begin
  if v_server then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if old.paid_at is not null or old.eft_ref is not null then
      raise exception 'Part of this shift is already paid or being paid, so its payouts can''t be replaced';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.approval_status in ('approved', 'declined') then
      raise exception 'Only an owner or regional manager can approve or decline a payout';
    end if;
    if new.paid_at is not null or new.eft_ref is not null then
      raise exception 'Only Mise can record a payout as paid';
    end if;
    return new;
  end if;

  -- UPDATE
  if old.paid_at is not null then
    raise exception 'This payout is already paid and can''t be changed';
  end if;
  if new.paid_at is distinct from old.paid_at or new.eft_ref is distinct from old.eft_ref then
    raise exception 'Only Mise can record a payout as paid';
  end if;
  if new.approval_status is distinct from old.approval_status then
    raise exception 'Only an owner or regional manager can approve or decline a payout';
  end if;
  -- Figures changed after approval: back on hold.
  if old.approval_status = 'approved' and (
       new.calculated_amount is distinct from old.calculated_amount
    or new.hours_worked is distinct from old.hours_worked
    or new.server_sales is distinct from old.server_sales
    or new.staff_id is distinct from old.staff_id) then
    new.approval_status := 'pending';
    new.approval_note := coalesce(old.approval_note, '') || ' (Changed after approval.)';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_payout_approval on public.tip_allocations;
create trigger guard_payout_approval
  before insert or update or delete on public.tip_allocations
  for each row execute function public.guard_payout_approval();
