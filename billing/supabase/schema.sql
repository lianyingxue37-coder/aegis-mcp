-- Aegis-MCP license store (Supabase / PostgreSQL)
-- Run this in the Supabase SQL editor before pointing the billing server at it.

create table if not exists public.aegis_licenses (
  key                text primary key,
  tier               text not null check (tier in ('community', 'pro', 'team')),
  email              text,
  status             text not null default 'active' check (status in ('active', 'revoked', 'expired')),
  source             text,
  stripe_session_id  text,
  stripe_customer_id text,
  stripe_subscription_id text,
  issued_at          timestamptz not null default now(),
  expires_at         timestamptz,
  activations        integer not null default 0,
  last_node          text
);

-- Keep existing installations compatible with recurring plans.
alter table public.aegis_licenses add column if not exists stripe_subscription_id text;

create index if not exists aegis_licenses_email_idx on public.aegis_licenses (email);
create index if not exists aegis_licenses_tier_idx on public.aegis_licenses (tier);
create index if not exists aegis_licenses_subscription_idx on public.aegis_licenses (stripe_subscription_id);
create unique index if not exists aegis_licenses_checkout_idx on public.aegis_licenses (stripe_session_id)
  where source = 'stripe_checkout';

-- The billing server writes with the service role key and bypasses RLS.
-- Keep RLS on so anon keys cannot enumerate licenses.
alter table public.aegis_licenses enable row level security;

-- Only the service role may read/write.
drop policy if exists "service role full access" on public.aegis_licenses;
create policy "service role full access"
  on public.aegis_licenses
  for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');
