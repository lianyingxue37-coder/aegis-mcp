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
grant select, insert, update on public.aegis_licenses to service_role;

-- Only the service role may read/write.
drop policy if exists "service role full access" on public.aegis_licenses;
create policy "service role full access"
  on public.aegis_licenses
  for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

create table if not exists public.aegis_manual_orders (
  id            uuid primary key,
  access_hash   text not null,
  plan          text not null check (plan in ('PRO_MONTHLY', 'PRO_LIFETIME')),
  email         text not null,
  payer_note    text not null,
  amount        integer not null check (amount > 0),
  currency      text not null check (currency = 'cny'),
  status        text not null default 'pending' check (status in ('pending', 'paid')),
  created_at    timestamptz not null default now(),
  paid_at       timestamptz,
  payment_hash  text unique,
  license_key   text unique references public.aegis_licenses(key),
  check (
    (status = 'pending' and paid_at is null and payment_hash is null and license_key is null)
    or (status = 'paid' and paid_at is not null and payment_hash is not null and license_key is not null)
  )
);

alter table public.aegis_manual_orders enable row level security;
revoke all on public.aegis_manual_orders from public, anon, authenticated;
grant select, insert, update on public.aegis_manual_orders to service_role;
create index if not exists aegis_manual_orders_pending_idx
  on public.aegis_manual_orders (created_at) where status = 'pending';

-- Lock the order and create its license in the same transaction. A payment
-- reference can only be applied once, even if two orders are approved together.
create or replace function public.aegis_confirm_manual_order(
  p_id uuid, p_reference text, p_amount integer, p_key text, p_monthly_expiry timestamptz
)
returns table (outcome text, buyer_email text, issued_key text)
language plpgsql
set search_path = ''
as $$
declare
  current_order public.aegis_manual_orders%rowtype;
begin
  select orders.* into current_order
    from public.aegis_manual_orders as orders
    where orders.id = p_id
    for update;
  if not found then
    return query select 'not_found'::text, null::text, null::text;
    return;
  end if;
  if current_order.amount <> p_amount then
    return query select 'amount_mismatch'::text, null::text, null::text;
    return;
  end if;
  if current_order.status = 'paid' then
    return query select
      case when current_order.payment_hash = p_reference then 'already_paid' else 'payment_mismatch' end,
      null::text, null::text;
    return;
  end if;

  begin
    insert into public.aegis_licenses (key, tier, email, source, expires_at)
      values (p_key, 'pro', current_order.email, 'manual_qr',
        case when current_order.plan = 'PRO_MONTHLY' then p_monthly_expiry else null end);
    update public.aegis_manual_orders
      set status = 'paid', paid_at = now(), payment_hash = p_reference, license_key = p_key
      where id = p_id;
  exception when unique_violation then
    if exists (select 1 from public.aegis_manual_orders where payment_hash = p_reference) then
      return query select 'duplicate_payment'::text, null::text, null::text;
      return;
    end if;
    raise;
  end;
  return query select 'approved'::text, current_order.email, p_key;
end;
$$;

revoke execute on function public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)
  to service_role;
