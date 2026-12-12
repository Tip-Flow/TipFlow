-- Comps and promos: payment types on the cashout that nobody tips out on.
-- Each restaurant group has its own list; Mise matches the start of each name
-- (the cashout cuts long names short, e.g. "PROMO - MANA").
alter table public.locations add column if not exists comp_tenders text[] not null default '{}';

-- The Warehouse group's list (from Bryce, Dec 11), for Canteen Ossington.
update public.locations set comp_tenders = array[
  '2for1 UBER Deal', 'Beer Batter', 'Brunch Promo', 'Front Line Worker', 'Kitchen Recipe',
  'Loyalty Card', 'Meal - Kitchen', 'Meal - Manager', 'Meal - Regional', 'Meal - Support',
  'Pay Day Promo', 'Poker Chip', 'Promo - DJ', 'Promo - Manager', 'Promo - Marketing',
  'Walk Out', 'RB Whistler', 'QSA', '50%', '50% Food', '6th Lunch', 'Brunch 40%',
  'Burger n Beer', 'Game Day Shot', 'Killing It', 'Sock Drive', 'Student 10%'
]
where name = 'Canteen Ossington';
