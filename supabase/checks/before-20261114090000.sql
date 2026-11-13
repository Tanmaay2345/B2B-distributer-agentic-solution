-- READ-ONLY pre-check for supabase/migrations/20261114090000_job_runner_ticks.sql and for the schedule
-- (supabase/manual/schedule-document-jobs.sql). It only reads the catalog; it creates, changes and deletes nothing.
-- Rows 1–3 must be ok before the migration. Rows 4–5 must be ok before the schedule: they say whether pg_cron and
-- pg_net can be enabled on this project at all (available, whether or not they are enabled yet).
select n, "check", expected, actual, case when actual = expected then 'ok' else 'STOP' end as result
from (
  select 1 as n, 'the document jobs tables (D-117) are present' as "check", '2' as expected,
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('document_jobs', 'document_job_steps')) as actual
  union all
  select 2, 'the new table does not exist yet', '0',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename = 'job_runner_ticks')
  union all
  select 3, 'the connected role can create tables in public', 'true',
         has_schema_privilege(current_user, 'public', 'create')::text
  union all
  select 4, 'pg_cron is available on this project', '1',
         (select count(*)::text from pg_available_extensions where name = 'pg_cron')
  union all
  select 5, 'pg_net is available on this project', '1',
         (select count(*)::text from pg_available_extensions where name = 'pg_net')
) c
order by n;

-- Information only (no ok/STOP): which of the two are already enabled, and Vault (used to keep the secret out of the
-- schedule's text).
select name, default_version, installed_version from pg_available_extensions where name in ('pg_cron', 'pg_net', 'supabase_vault') order by name;
