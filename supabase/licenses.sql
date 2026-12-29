-- Licenses (prepared in /admin or bought with Buy now), signed + paid in the licensing portal, plus licensing settings
-- and the private photo-ID bucket. Only the server (secret key) can read or write. Ran in Supabase 2026-12-29.
create table if not exists public.licenses (
  id uuid primary key default gen_random_uuid(),
  customer_id text not null, email text,
  created_at timestamptz not null default now(),
  status text not null default 'prepared',
  state text not null, fields jsonb not null default '{}'::jsonb, fee_cents integer not null,
  signed jsonb, signed_at timestamptz, doc_sha text, id_path text,
  pay_link_id text, pay_url text, order_id text, paid_at timestamptz, receipt_url text, countersigned jsonb
);
create index if not exists licenses_customer on public.licenses (customer_id);
alter table public.licenses enable row level security;
create table if not exists public.settings (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
alter table public.settings enable row level security;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('license-ids', 'license-ids', false, 10485760, array['image/jpeg','image/png','image/webp','image/heic','image/heif','application/pdf'])
on conflict (id) do update set public = false;
