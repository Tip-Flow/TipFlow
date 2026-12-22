-- Push position names by id, learned from punches. Push's schedule sends only
-- the position id, so this lets Mise tell what someone was scheduled to work.
alter table public.locations
  add column if not exists push_positions jsonb not null default '{}'::jsonb;
