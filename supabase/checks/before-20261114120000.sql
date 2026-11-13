-- READ-ONLY pre-check for supabase/migrations/20261114120000_live_drafts.sql. Reads the catalog only. Every row must be ok.
select n, "check", expected, actual, case when actual = expected then 'ok' else 'STOP' end as result
from (
  select 1 as n, 'draft_orders and draft_order_lines exist' as "check", '2' as expected,
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('draft_orders', 'draft_order_lines')) as actual
  union all
  select 2, 'none of the new tables exists yet', '0',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('retailers', 'retailer_aliases', 'products', 'product_aliases'))
  union all
  select 3, 'the new columns do not exist yet', '0',
         (select count(*)::text from information_schema.columns where table_schema = 'public' and ((table_name = 'draft_orders' and column_name in ('retailer_id', 'review_state', 'based_on_revision')) or (table_name = 'draft_order_lines' and column_name in ('product_id', 'match_state'))))
  union all
  select 4, 'the quantity check to be replaced has its expected name', '1',
         (select count(*)::text from pg_constraint where conname = 'draft_order_lines_qnty_check')
  union all
  select 5, 'app_private schema exists (membership check, trigger function)', '1',
         (select count(*)::text from pg_namespace where nspname = 'app_private')
  union all
  select 6, 'the connected role can create tables in public', 'true',
         has_schema_privilege(current_user, 'public', 'create')::text
) c
order by n;
