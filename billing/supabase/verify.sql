-- Aegis-MCP production schema check (Supabase SQL editor, read-only).
-- Run after schema.sql. Every row should report ok = true.

with checks(item, ok) as (
  values
    ('table aegis_licenses',
      to_regclass('public.aegis_licenses') is not null),
    ('table aegis_manual_orders',
      to_regclass('public.aegis_manual_orders') is not null),
    ('column aegis_licenses.stripe_subscription_id',
      exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'aegis_licenses'
                and column_name = 'stripe_subscription_id')),
    ('unique index aegis_licenses_checkout_idx (one license per Stripe session)',
      exists (select 1 from pg_indexes
              where schemaname = 'public' and indexname = 'aegis_licenses_checkout_idx'
                and indexdef ilike 'create unique index%')),
    ('unique payment_hash on aegis_manual_orders (one license per payment reference)',
      exists (select 1 from pg_indexes
              where schemaname = 'public' and tablename = 'aegis_manual_orders'
                and indexdef ilike 'create unique index%(payment_hash)%')),
    ('unique license_key on aegis_manual_orders',
      exists (select 1 from pg_indexes
              where schemaname = 'public' and tablename = 'aegis_manual_orders'
                and indexdef ilike 'create unique index%(license_key)%')),
    ('row level security on aegis_licenses',
      coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.aegis_licenses')), false)),
    ('row level security on aegis_manual_orders',
      coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.aegis_manual_orders')), false)),
    ('anon cannot read aegis_manual_orders',
      to_regclass('public.aegis_manual_orders') is not null
      and not has_table_privilege('anon', 'public.aegis_manual_orders', 'select')),
    ('function aegis_confirm_manual_order',
      to_regprocedure('public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)') is not null),
    ('anon cannot execute aegis_confirm_manual_order',
      to_regprocedure('public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)') is not null
      and not has_function_privilege('anon',
        'public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)', 'execute')),
    ('service_role can execute aegis_confirm_manual_order',
      to_regprocedure('public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)') is not null
      and has_function_privilege('service_role',
        'public.aegis_confirm_manual_order(uuid, text, integer, text, timestamptz)', 'execute'))
)
select item, ok from checks order by ok, item;
