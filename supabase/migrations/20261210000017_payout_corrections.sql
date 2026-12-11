-- Corrections to shifts that are already paid.
--
-- A paid payout is never edited. A correction is a new, linked adjustment:
--   topup    – someone was underpaid. Approved by the owner/regional, then
--              paid as a normal EFT on a small "correction" shift.
--   recovery – someone was overpaid. Approved by the owner/regional, then the
--              EMPLOYEE accepts or disputes it in the app. Only once they accept
--              is it taken from their next EFT payout(s) (up to 100% of each).
-- The GM proposes; Mise works out the amounts; the GM can never approve,
-- send money or change bank details. Everything here is server-only: the app
-- goes through the payout-corrections function.

-- ── Correction shifts ────────────────────────────────────────────────────
alter table public.shifts
  add column if not exists corrects_shift_id uuid references public.shifts(id);

-- ── Adjustments ──────────────────────────────────────────────────────────
create table if not exists public.payout_adjustments (
  id uuid primary key default gen_random_uuid(),
  location_id uuid not null references public.locations(id) on delete cascade,
  shift_id uuid not null references public.shifts(id),          -- the paid shift being corrected
  staff_id uuid not null references public.staff_members(id),
  kind text not null check (kind in ('topup', 'recovery')),
  amount_cents integer not null check (amount_cents > 0),
  paid_before_cents integer not null,                           -- what they'd had for the shift
  corrected_cents integer not null,                             -- what Mise worked out it should be
  reason text not null,
  breakdown jsonb,                                              -- the corrected statement
  flags text[] not null default '{}',                          -- Mise's warnings for the approver
  status text not null default 'pending_approval' check (status in (
    'pending_approval',   -- waiting for the owner/regional
    'declined',           -- owner/regional said no
    'approved',           -- top-up approved: ready to pay in Payouts
    'paid',               -- top-up sent
    'awaiting_staff',     -- recovery approved: waiting for the employee
    'accepted',           -- employee accepted: taken from their next payout(s)
    'disputed',           -- employee disputed: back with the owner/regional
    'recovered',          -- fully taken back
    'settled_offline',    -- owner/regional recorded it settled outside Mise
    'cancelled'           -- owner/regional withdrew it
  )),
  proposed_by uuid not null references auth.users(id),
  proposed_at timestamptz not null default now(),
  decided_by uuid references auth.users(id),
  decided_at timestamptz,
  decision_note text,
  staff_responded_at timestamptz,
  staff_note text,
  staff_consent_text text,                                      -- exactly what the employee agreed to
  topup_shift_id uuid references public.shifts(id),
  topup_allocation_id uuid references public.tip_allocations(id),
  recovered_cents integer not null default 0
);
create index if not exists payout_adjustments_loc on public.payout_adjustments (location_id, proposed_at desc);
create index if not exists payout_adjustments_staff on public.payout_adjustments (staff_id, status);
alter table public.payout_adjustments enable row level security;

-- Money taken back from a payout. 'reserved' while the EFT is being sent,
-- 'applied' once it has gone; a failed send releases the reservation.
create table if not exists public.recovery_applications (
  id uuid primary key default gen_random_uuid(),
  adjustment_id uuid not null references public.payout_adjustments(id),
  allocation_id uuid not null references public.tip_allocations(id),
  cents integer not null check (cents > 0),
  status text not null default 'reserved' check (status in ('reserved', 'applied')),
  created_at timestamptz not null default now(),
  unique (adjustment_id, allocation_id)
);
alter table public.recovery_applications enable row level security;

-- ── Guards: only the server makes correction shifts or their payouts ───────
create or replace function public.guard_correction_shifts()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('postgres', 'supabase_admin', 'service_role')
     or coalesce(auth.role(), '') = 'service_role' then
    return coalesce(new, old);
  end if;
  if tg_op = 'INSERT' and new.corrects_shift_id is not null then
    raise exception 'Only Mise can create a correction';
  end if;
  if tg_op = 'UPDATE' and new.corrects_shift_id is distinct from old.corrects_shift_id then
    raise exception 'Only Mise can create a correction';
  end if;
  return coalesce(new, old);
end;
$$;
drop trigger if exists guard_correction_shifts on public.shifts;
create trigger guard_correction_shifts
  before insert or update on public.shifts
  for each row execute function public.guard_correction_shifts();

create or replace function public.guard_correction_payouts()
returns trigger
language plpgsql
as $$
declare
  v_shift uuid;
begin
  if tg_op = 'DELETE' then v_shift := old.shift_id; else v_shift := new.shift_id; end if;
  if current_user in ('postgres', 'supabase_admin', 'service_role')
     or coalesce(auth.role(), '') = 'service_role' then
    return coalesce(new, old);
  end if;
  if exists (select 1 from shifts s where s.id = v_shift and s.corrects_shift_id is not null) then
    raise exception 'Corrections are made through Mise only';
  end if;
  return coalesce(new, old);
end;
$$;
drop trigger if exists guard_correction_payouts on public.tip_allocations;
create trigger guard_correction_payouts
  before insert or update or delete on public.tip_allocations
  for each row execute function public.guard_correction_payouts();

-- ── Recovery: reserve, release, apply (server only) ──────────────────────
-- Reserve what this staff member has accepted to repay, up to the whole
-- payout (100%). Rows are locked so two payouts at once can't both take it.
-- Safe to call again for the same payout: returns what's already reserved.
create or replace function public.reserve_recovery(p_allocation_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff uuid;
  v_amount integer;
  v_left integer;
  v_owed integer;
  v_take integer;
  v_total integer := 0;
  v_all_owed integer;
  r record;
begin
  select a.staff_id, round(a.calculated_amount)::int into v_staff, v_amount
    from tip_allocations a where a.id = p_allocation_id and a.paid_at is null;
  if v_staff is null or v_amount is null or v_amount <= 0 then return 0; end if;

  select coalesce(sum(cents), 0) into v_total
    from recovery_applications where allocation_id = p_allocation_id;
  if v_total > 0 then return v_total; end if;

  -- Never leave a sliver the EFT fee can't cover: if what would be left
  -- after taking everything owed is 1–99¢, leave $1.00 instead.
  select coalesce(sum(adj.amount_cents - coalesce((select sum(ra.cents) from recovery_applications ra where ra.adjustment_id = adj.id), 0)), 0)
    into v_all_owed
    from payout_adjustments adj
   where adj.staff_id = v_staff and adj.kind = 'recovery' and adj.status = 'accepted';
  if v_all_owed <= 0 then return 0; end if;
  v_left := v_amount;
  if v_amount - v_all_owed between 1 and 99 then v_left := greatest(v_amount - 100, 0); end if;
  for r in
    select adj.id, adj.amount_cents
      from payout_adjustments adj
     where adj.staff_id = v_staff and adj.kind = 'recovery' and adj.status = 'accepted'
     order by adj.staff_responded_at, adj.id
     for update
  loop
    exit when v_left <= 0;
    select r.amount_cents - coalesce(sum(ra.cents), 0) into v_owed
      from recovery_applications ra where ra.adjustment_id = r.id;
    if v_owed <= 0 then continue; end if;
    v_take := least(v_owed, v_left);
    insert into recovery_applications (adjustment_id, allocation_id, cents)
      values (r.id, p_allocation_id, v_take);
    v_left := v_left - v_take;
    v_total := v_total + v_take;
  end loop;
  return v_total;
end;
$$;

create or replace function public.release_recovery(p_allocation_id uuid)
returns void
language sql
security definer
set search_path = public
as $$
  delete from recovery_applications where allocation_id = p_allocation_id and status = 'reserved';
$$;

create or replace function public.apply_recovery(p_allocation_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sum integer;
begin
  update recovery_applications set status = 'applied'
   where allocation_id = p_allocation_id and status = 'reserved';
  select coalesce(sum(cents), 0)::int into v_sum
    from recovery_applications where allocation_id = p_allocation_id and status = 'applied';
  -- Show it on the payout statement (staff app and Payouts).
  if v_sum > 0 then
    update tip_allocations a
       set breakdown = jsonb_set(
             coalesce(a.breakdown, '{}'::jsonb), '{lines}',
             coalesce(a.breakdown->'lines', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
               'label', 'Repayment you accepted (overpaid on an earlier shift)', 'cents', -v_sum)))
           || jsonb_build_object('repaid_cents', v_sum, 'sent_cents', round(a.calculated_amount)::int - v_sum)
     where a.id = p_allocation_id
       and coalesce((a.breakdown->>'repaid_cents')::int, 0) = 0;
  end if;
  update payout_adjustments adj
     set recovered_cents = t.done,
         status = case when t.done >= adj.amount_cents then 'recovered' else adj.status end
    from (
      select ra.adjustment_id, sum(ra.cents)::int as done
        from recovery_applications ra
       where ra.status = 'applied'
         and ra.adjustment_id in (select adjustment_id from recovery_applications where allocation_id = p_allocation_id)
       group by ra.adjustment_id
    ) t
   where adj.id = t.adjustment_id;
end;
$$;

revoke all on function public.reserve_recovery(uuid) from public, anon, authenticated;
revoke all on function public.release_recovery(uuid) from public, anon, authenticated;
revoke all on function public.apply_recovery(uuid) from public, anon, authenticated;
grant execute on function public.reserve_recovery(uuid) to service_role;
grant execute on function public.release_recovery(uuid) to service_role;
grant execute on function public.apply_recovery(uuid) to service_role;
