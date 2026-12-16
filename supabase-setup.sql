-- Morya Agency Billing v3.14: single private JSONB state row.
-- Run this once in Supabase Dashboard > SQL Editor > New query.
create table if not exists public.app_state (
  id integer primary key check (id = 1),
  data jsonb not null default '{"products":[],"customers":[],"invoices":[],"deletedInvoices":[],"settings":{"lowStockThreshold":5}}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Keep the table private. The Node.js server uses the service-role key server-side.
alter table public.app_state enable row level security;
revoke all on table public.app_state from anon, authenticated;
