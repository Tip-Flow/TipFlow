-- GM controls, the rest:
--   payout_changes  – every change to a payout line: who, when, before/after
--   mise_alerts     – things the owner/regional should know about
--   locations.approval_over_cents – hold any payout over this amount
-- Both tables are server-only (no app policies): the app reads them through
-- the approve-payout function, which checks the caller is owner/regional.

-- ── Change log ────────────────────────────────────────────────────────────
create table if not exists public.payout_changes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  location_id uuid,
  shift_id uuid,
  allocation_id uuid,
  staff_id uuid,
  action text not null,           -- created | changed | removed | held | approved | declined | paid | cash_paid
  changed_by uuid,                -- auth user (null = Mise itself)
  before jsonb,
  after jsonb
);
alter table public.payout_changes enable row level security;
create index if not exists payout_changes_loc_at on public.payout_changes (location_id, at desc);

-- ── Alerts ────────────────────────────────────────────────────────────────
create table if not exists public.mise_alerts (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  location_id uuid not null references public.locations(id) on delete cascade,
  kind text not null,             -- needs_approval | cash_paid | switched_off | missing_shift
  title text not null,
  body text,
  staff_id uuid,
  shift_id uuid,
  created_by uuid,
  resolved_at timestamptz,
  resolved_by uuid
);
alter table public.mise_alerts enable row level security;
create index if not exists mise_alerts_open on public.mise_alerts (location_id, created_at desc) where resolved_at is null;

-- ── Approval over an amount (off when null) ──────────────────────────────
alter table public.locations add column if not exists approval_over_cents integer
  check (approval_over_cents is null or approval_over_cents > 0);

-- Only the server (approve-payout, owner/regional only) may change it.
create or replace function public.guard_location_controls()
returns trigger language plpgsql as $$
begin
  if new.approval_over_cents is distinct from old.approval_over_cents
     and not (current_user in ('postgres', 'supabase_admin', 'service_role')
              or coalesce(auth.role(), '') = 'service_role') then
    raise exception 'Only the owner or a regional manager can change the approval limit';
  end if;
  return new;
end $$;
drop trigger if exists guard_location_controls on public.locations;
create trigger guard_location_controls before update on public.locations
  for each row execute function public.guard_location_controls();

-- Who recorded cash as handed over (set by mark-cash-paid, which runs as the server).
alter table public.tip_allocations add column if not exists paid_by uuid;

-- ── Log every payout change, and raise alerts ────────────────────────────
create or replace function public.log_payout_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  r record := coalesce(new, old);
  v_loc uuid;
  v_name text;
  v_action text;
  v_before jsonb;
  v_after jsonb;
  v_who uuid := auth.uid();
begin
  select s.location_id into v_loc from shifts s where s.id = r.shift_id;
  select sm.name into v_name from staff_members sm where sm.id = r.staff_id;

  if tg_op = 'INSERT' then
    v_action := 'created';
  elsif tg_op = 'DELETE' then
    v_action := 'removed';
  elsif new.paid_at is not null and old.paid_at is null then
    v_action := case when new.eft_ref = 'CASH' then 'cash_paid' else 'paid' end;
  elsif new.approval_status is distinct from old.approval_status then
    v_action := case new.approval_status when 'approved' then 'approved' when 'declined' then 'declined'
                                         when 'pending' then 'held' else 'changed' end;
  elsif new.calculated_amount is distinct from old.calculated_amount
     or new.hours_worked is distinct from old.hours_worked
     or new.server_sales is distinct from old.server_sales then
    v_action := 'changed';
  else
    return null; -- claims, notes, statements: nothing worth logging
  end if;

  -- The server acts for people: use who it recorded.
  if v_who is null and tg_op = 'UPDATE' then
    v_who := case v_action
      when 'approved' then new.approval_decided_by
      when 'declined' then new.approval_decided_by
      when 'cash_paid' then new.paid_by
      else null end;
  end if;

  if tg_op <> 'INSERT' then
    v_before := jsonb_build_object('amount', old.calculated_amount, 'hours', old.hours_worked,
      'sales', old.server_sales, 'approval', old.approval_status, 'paid', old.paid_at is not null);
  end if;
  if tg_op <> 'DELETE' then
    v_after := jsonb_build_object('amount', new.calculated_amount, 'hours', new.hours_worked,
      'sales', new.server_sales, 'approval', new.approval_status, 'paid', new.paid_at is not null,
      'note', new.approval_note);
  end if;

  insert into payout_changes (location_id, shift_id, allocation_id, staff_id, action, changed_by, before, after)
  values (v_loc, r.shift_id, r.id, r.staff_id, v_action, v_who, v_before, v_after);

  -- Alerts for the owner/regional.
  if v_loc is not null and tg_op <> 'DELETE' and new.approval_status = 'pending'
     and (tg_op = 'INSERT' or old.approval_status is distinct from 'pending') then
    insert into mise_alerts (location_id, kind, title, body, staff_id, shift_id, created_by)
    values (v_loc, 'needs_approval',
            format('%s: $%s waiting for approval', coalesce(v_name, 'Someone'), to_char(round(new.calculated_amount) / 100.0, 'FM9999990.00')),
            new.approval_note, new.staff_id, new.shift_id, v_who);
  end if;
  if v_loc is not null and v_action = 'cash_paid' then
    insert into mise_alerts (location_id, kind, title, body, staff_id, shift_id, created_by)
    values (v_loc, 'cash_paid',
            format('%s: $%s paid in cash', coalesce(v_name, 'Someone'), to_char(round(new.calculated_amount) / 100.0, 'FM9999990.00')),
            'Recorded by the GM as handed over.', new.staff_id, new.shift_id, v_who);
  end if;
  return null;
end $$;

drop trigger if exists log_payout_change on public.tip_allocations;
create trigger log_payout_change after insert or update or delete on public.tip_allocations
  for each row execute function public.log_payout_change();

-- ── The server check, now with the approval limit ────────────────────────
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
  v_limit integer;
begin
  select s.location_id, s.date into v_loc, v_date from shifts s where s.id = p_shift_id;
  if v_loc is null then return; end if;
  select l.approval_over_cents into v_limit from locations l where l.id = v_loc;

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
    case when v_limit is not null and round(a.calculated_amount) > v_limit
      then format('Over the $%s approval limit', to_char(v_limit / 100.0, 'FM9999990.00')) end,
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
