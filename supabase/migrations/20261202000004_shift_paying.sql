-- Whole-shift payouts run on the server (pay-shift). While it runs the shift
-- is 'paying'; payout_note says how far it got or what needs attention.
alter table public.shifts add column if not exists payout_note text;
alter table public.shifts add column if not exists payout_started_at timestamptz;
