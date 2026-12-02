-- Each payout keeps a statement of how it was worked out (tips, each
-- tip-out, bar or pool share with hours), and each shift keeps a summary.
alter table public.tip_allocations add column if not exists breakdown jsonb;
alter table public.shifts add column if not exists breakdown jsonb;
