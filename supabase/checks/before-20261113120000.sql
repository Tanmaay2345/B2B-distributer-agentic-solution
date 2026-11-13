-- READ-ONLY pre-check for supabase/migrations/20261113120000_document_jobs.sql.
-- It only reads the catalog; it creates, changes and deletes nothing. Every row must show result = ok.
-- Any STOP: do not run the migration. (Not a migration: it lives outside supabase/migrations on purpose.)
select n, "check", expected, actual, case when actual = expected then 'ok' else 'STOP' end as result
from (
  select 1 as n, 'the tables the new ones refer to are present' as "check", '2' as expected,
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('organizations', 'batches')) as actual
  union all
  select 2, 'none of the new tables exists yet', '0',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('document_jobs', 'document_job_steps'))
  union all
  select 3, 'organizations and batches have their primary keys', '2',
         (select count(*)::text from pg_constraint where conrelid in ('public.organizations'::regclass, 'public.batches'::regclass) and contype = 'p')
  union all
  select 4, 'the membership check used by the read policies exists', '1',
         (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app_private' and p.proname = 'is_member')
  union all
  select 5, 'the connected role can create tables in public', 'true',
         has_schema_privilege(current_user, 'public', 'create')::text
) c
order by n;
