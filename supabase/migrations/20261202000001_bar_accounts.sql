-- Bar accounts (AM BAR, PM BAR …) are shared pots, not people.
-- Each night the GM picks everyone who worked that bar; Calculate splits
-- the pot between them by their Push hours.

alter table public.pos_report_lines
  add column if not exists bar_staff_ids uuid[] not null default '{}';

-- What % of a bar's own sales it tips out to the house pool.
-- 0 until the restaurant's real figure is set.
alter table public.locations
  add column if not exists bar_to_house_pct numeric(5,2) not null default 0
    check (bar_to_house_pct >= 0 and bar_to_house_pct <= 100);

-- Existing reports: mark bar accounts, carry over the one person each was
-- matched to as that night's bartender, and clear the single match.
update public.pos_report_lines
   set account_kind = 'bar',
       bar_staff_ids = case when staff_member_id is null then '{}'::uuid[] else array[staff_member_id] end,
       staff_member_id = null
 where pos_employee_name ~* '\mBAR\M'
   and coalesce(account_kind, 'staff') = 'staff';

-- A bar account is never remembered as one person.
delete from public.pos_employee_map m
 using public.pos_report_lines l
  join public.pos_reports r on r.id = l.report_id
 where l.account_kind = 'bar'
   and r.location_id = m.location_id
   and l.pos_employee_key = m.pos_employee_key;
