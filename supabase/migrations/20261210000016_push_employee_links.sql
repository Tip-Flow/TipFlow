-- Remember which Push employee is which Mise staff member, once.
-- Hours used to be matched by exact name only, so "Anna King" in Push and
-- "Anna K" in Mise never met and her hours silently dropped out of Calculate.
--
-- push_key is 'id:<Push employee id>' when Push sends an id, otherwise
-- 'name:<normalised name>'. One Push employee links to one staff member;
-- a staff member can have more than one key (e.g. a name change in Push).
create table if not exists public.push_employee_links (
  location_id uuid not null references public.locations(id) on delete cascade,
  push_key text not null,
  push_employee_name text not null default '',
  staff_member_id uuid not null references public.staff_members(id) on delete cascade,
  linked_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (location_id, push_key)
);

create index if not exists push_employee_links_staff_idx
  on public.push_employee_links (staff_member_id);

-- Only the server functions (service role) read or write links.
alter table public.push_employee_links enable row level security;
