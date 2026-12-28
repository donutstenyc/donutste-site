-- Donutste website order backup (read by /admin if Square is down). Only the server (service key) can read or write.
create table if not exists public.orders_backup (
  id text primary key,
  created_at timestamptz not null default now(),
  state text, location text, total integer, paid boolean,
  name text, email text, phone text, pickup timestamptz, note text,
  items jsonb, receipt_url text
);
alter table public.orders_backup enable row level security;
