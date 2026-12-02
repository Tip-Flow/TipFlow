-- Approvals: a payout the GM changed by hand (report figures typed over,
-- someone added who isn't on the report, hours typed instead of Push) is
-- held as 'pending' until the owner or a regional manager approves it.
alter table public.tip_allocations
  add column if not exists approval_status text
    check (approval_status in ('pending', 'approved', 'declined')),
  add column if not exists approval_note text,           -- what changed + the GM's reason
  add column if not exists approval_decided_by uuid references auth.users(id),
  add column if not exists approval_decided_at timestamptz,
  add column if not exists approval_decision_note text;  -- the approver's note

-- Only the server (the approve-payout function, which checks the person is
-- an owner/regional for that location) may approve or decline, or lift a hold.
create or replace function public.guard_payout_approval()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('postgres', 'supabase_admin', 'service_role')
     or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.approval_status in ('approved', 'declined') then
      raise exception 'Only an owner or regional manager can approve or decline a payout';
    end if;
  elsif new.approval_status is distinct from old.approval_status then
    raise exception 'Only an owner or regional manager can approve or decline a payout';
  end if;
  return new;
end $$;

drop trigger if exists guard_payout_approval on public.tip_allocations;
create trigger guard_payout_approval
  before insert or update on public.tip_allocations
  for each row execute function public.guard_payout_approval();
