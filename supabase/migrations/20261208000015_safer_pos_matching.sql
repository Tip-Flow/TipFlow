-- Remember POS matches by account number AND name.
-- Squirrel can reuse an account number for a different account (Nov 6: a
-- "PARTY" account came in on a number Mise had linked to Anna King, so Mise
-- matched the party's tips to her). A match is now reused automatically only
-- for the same name. Older matches (saved without a name) are reused only
-- when the account name looks like the staff member's name.
alter table public.pos_employee_map
  add column if not exists pos_employee_name text not null default '';

alter table public.pos_employee_map drop constraint if exists pos_employee_map_pkey;
alter table public.pos_employee_map
  add constraint pos_employee_map_pkey primary key (location_id, pos_employee_key, pos_employee_name);
