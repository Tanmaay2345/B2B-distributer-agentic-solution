-- READ-ONLY pre-check for supabase/migrations/20261105120000_reading_reservations.sql.
-- It only reads the catalog; it creates, changes and deletes nothing. Every row must show result = ok.
-- Any STOP: do not run the migration. (Not a migration: it lives outside supabase/migrations on purpose.)
select n, "check", expected, actual, case when actual = expected then 'ok' else 'STOP' end as result
from (
  select 1 as n, 'existing application tables are present' as "check", '13' as expected,
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('organizations', 'memberships', 'batches', 'batch_edits', 'extractions', 'approvals', 'draft_orders', 'draft_order_lines', 'transcriptions', 'proposals', 'clarifications', 'audit_events', 'agent_tasks')) as actual
  union all
  select 2, 'none of the new tables exists yet', '0',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('reading_reservations', 'reading_provider_calls', 'reading_blocks', 'demo_passes', 'voice_reservations', 'voice_provider_calls'))
  union all
  select 3, 'organizations has its primary key (the new foreign keys need it)', '1',
         (select count(*)::text from pg_constraint where conrelid = 'public.organizations'::regclass and contype = 'p')
  union all
  select 4, 'the connected role can create tables in public', 'true',
         has_schema_privilege(current_user, 'public', 'create')::text
) c
order by n;
