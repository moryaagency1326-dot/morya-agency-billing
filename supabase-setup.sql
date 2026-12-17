-- Morya Agency Billing: split product storage for faster product saves.
-- Run this in Supabase Dashboard > SQL Editor. Safe to run more than once.

create table if not exists public.app_state (
  id integer primary key check (id = 1),
  data jsonb not null default '{"customers":[],"invoices":[],"deletedInvoices":[],"settings":{"lowStockThreshold":5}}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.app_products (
  id text primary key,
  data jsonb not null
);

alter table public.app_state enable row level security;
alter table public.app_products enable row level security;
revoke all on table public.app_state from anon, authenticated;
revoke all on table public.app_products from anon, authenticated;

-- One-time migration: move products from the old app_state JSONB row.
-- Existing products are preserved; conflicts are left untouched.
insert into public.app_products (id, data)
select product->>'id', product
from public.app_state
cross join lateral jsonb_array_elements(
  case
    when jsonb_typeof(data->'products') = 'array' then data->'products'
    else '[]'::jsonb
  end
) as product
where coalesce(product->>'id','') <> ''
on conflict (id) do nothing;

-- Remove the old embedded product array after it has been copied.
update public.app_state
set data = data - 'products'
where data ? 'products';
