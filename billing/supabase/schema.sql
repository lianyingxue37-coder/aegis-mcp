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
  issued_at          timestamptz not null default now(),
  expires_at         timestamptz,
  activations        integer not null default 0,
  last_node          text
);

create index if not exists aegis_licenses_email_idx on public.aegis_licenses (email);
create index if not exists aegis_licenses_tier_idx on public.aegis_licenses (tier);

-- The billing server writes with the service role key and bypasses RLS.
-- Keep RLS on so anon keys cannot enumerate licenses.
alter table public.aegis_licenses enable row level security;

-- Only the service role may read/write.
create policy "service role full access"
  on public.aegis_licenses
  for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');
