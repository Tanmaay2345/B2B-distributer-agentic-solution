-- READ-ONLY pre-check for supabase/migrations/20261023090000_agent_tasks_value_check.sql.
-- Run it in the Supabase SQL Editor BEFORE the migration. It only reads the catalog and counts
-- rows; it creates, changes and deletes nothing. Rows 1–13 should show result = ok
-- (rows 14–16 are information only). Any STOP: do not run the migration.
-- (Not a migration: it lives outside supabase/migrations on purpose.)

with c as (
  select
    to_regclass('public.organizations')  as organizations,
    to_regclass('public.batches')        as batches,
    to_regclass('public.proposals')      as proposals,
    to_regclass('public.audit_events')   as audit_events,
    to_regclass('public.agent_tasks')    as agent_tasks,
    to_regclass('auth.users')            as auth_users
)
select n, "check", expected, actual,
       case when n >= 14 then 'info' when actual = expected then 'ok' else 'STOP' end as result
from (
  select 1 as n, 'initial schema: all 12 application tables exist' as "check", '12' as expected,
         (select count(*) from pg_tables where schemaname = 'public' and tablename in
           ('organizations','memberships','batches','batch_edits','extractions','approvals','draft_orders',
            'draft_order_lines','transcriptions','proposals','clarifications','audit_events'))::text as actual
  union all
  select 2, 'auth.users exists (Supabase Auth)', 'true', ((select auth_users from c) is not null)::text
  union all
  select 3, 'app_private.is_member(uuid) exists (used by the new read policy)', 'true',
         (to_regprocedure('app_private.is_member(uuid)') is not null)::text
  union all
  select 4, 'agent_tasks does NOT exist yet (migration not applied)', 'true', ((select agent_tasks from c) is null)::text
  union all
  select 5, 'proposals.value_check does NOT exist yet', 'true',
         (not exists (select 1 from information_schema.columns
                      where table_schema = 'public' and table_name = 'proposals' and column_name = 'value_check'))::text
  union all
  select 6, 'audit_events has a constraint named audit_events_entity_type_check', 'true',
         exists (select 1 from pg_constraint
                 where conrelid = (select audit_events from c) and conname = 'audit_events_entity_type_check')::text
  union all
  select 7, 'that constraint still allows only batch and order', 'CHECK ((entity_type = ANY (ARRAY[''batch''::text, ''order''::text])))',
         coalesce((select pg_get_constraintdef(oid) from pg_constraint
                   where conrelid = (select audit_events from c) and conname = 'audit_events_entity_type_check'), '(missing)')
  union all
  select 8, 'audit_events.batch_id is currently NOT NULL', 'NO',
         coalesce((select is_nullable from information_schema.columns
                   where table_schema = 'public' and table_name = 'audit_events' and column_name = 'batch_id'), '(missing)')
  union all
  select 9, 'no constraint audit_events_batch_required yet', 'true',
         (not exists (select 1 from pg_constraint where conname = 'audit_events_batch_required'))::text
  union all
  select 10, 'no index named agent_tasks_request / agent_tasks_owner yet', 'true',
         (not exists (select 1 from pg_indexes where schemaname = 'public' and indexname in ('agent_tasks_request','agent_tasks_owner')))::text
  union all
  select 11, 'audit trail append-only trigger present', 'true',
         exists (select 1 from pg_trigger where tgname = 'audit_events_append_only')::text
  union all
  select 12, 'existing audit entity types are only batch/order', 'true',
         case when (select audit_events from c) is null then '(missing)' else
           (xpath('/row/v/text()', query_to_xml(
              'select (count(*) filter (where entity_type not in (''batch'',''order'')) = 0)::text as v from public.audit_events', false, true, '')))[1]::text end
  union all
  select 13, 'existing audit events without a document (must be 0)', '0',
         case when (select audit_events from c) is null then '(missing)' else
           (xpath('/row/v/text()', query_to_xml(
              'select count(*) as v from public.audit_events where batch_id is null', false, true, '')))[1]::text end
  union all
  select 14, 'info: rows in audit_events (the new check reads them all once)', '(any)',
         case when (select audit_events from c) is null then '(missing)' else
           (xpath('/row/v/text()', query_to_xml('select count(*) as v from public.audit_events', false, true, '')))[1]::text end
  union all
  select 15, 'info: rows in proposals', '(any)',
         case when (select proposals from c) is null then '(missing)' else
           (xpath('/row/v/text()', query_to_xml('select count(*) as v from public.proposals', false, true, '')))[1]::text end
  union all
  select 16, 'info: PostgreSQL version', '15 or later', current_setting('server_version')
) r
order by n;
