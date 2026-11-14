-- READ-ONLY verification of the SEPARATE Preview project for M9 (immediate Gemini → Cloud Vision fallback, D-137/D-138).
-- Run in the Preview project's SQL editor ONLY (check the project name at the top of the editor first). It reads the
-- catalog and counts rows; it creates, changes and deletes nothing. Not a migration: it lives outside supabase/migrations.
--
-- Part 1 — before the synthetic accounts (A2) and before any test: every row must show result = ok.
select n, "check", expected, actual, case when actual = expected then 'ok' else 'STOP' end as result
from (
  select 1 as n, 'base tables of the app (initial schema)' as "check", '12' as expected,
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('organizations', 'memberships', 'batches', 'batch_edits', 'extractions', 'approvals', 'draft_orders', 'draft_order_lines', 'transcriptions', 'proposals', 'clarifications', 'audit_events')) as actual
  union all
  select 2, 'agent tasks and proposals.value_check (second migration)', 'true',
         ((to_regclass('public.agent_tasks') is not null) and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'proposals' and column_name = 'value_check'))::text
  union all
  select 3, 'reading reservations (D-085 migration)', '3',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('reading_reservations', 'reading_provider_calls', 'reading_blocks'))
  union all
  select 4, 'document jobs and their steps (D-117 migration)', '2',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('document_jobs', 'document_job_steps'))
  union all
  select 5, 'job runner ticks (D-118 migration)', '1',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename = 'job_runner_ticks')
  union all
  select 6, 'Row Level Security on every one of those tables', '0',
         (select count(*)::text from pg_tables where schemaname = 'public' and not rowsecurity and tablename in ('organizations', 'memberships', 'batches', 'extractions', 'draft_orders', 'audit_events', 'reading_reservations', 'document_jobs', 'document_job_steps', 'job_runner_ticks'))
  union all
  select 7, 'LIVE_DRAFTS tables NOT created (LIVE_DRAFTS stays off)', '0',
         (select count(*)::text from pg_tables where schemaname = 'public' and tablename in ('retailers', 'retailer_aliases', 'products', 'product_aliases'))
  union all
  select 8, 'no non-synthetic organisation in this project', '0',
         (select count(*)::text from organizations where name not like 'SYNTHETIC TEST%')
  union all
  select 9, 'no documents yet (an empty project)', '0',
         (select count(*)::text from batches)
  union all
  select 10, 'the private documents bucket exists', 'true',
         (exists (select 1 from storage.buckets where id = 'documents' and not public))::text
) checks
order by n;

-- Part 2 — after the synthetic accounts (A2): expect 2 synthetic organisations, 2 owners, nothing else.
select o.name as organisation, count(m.user_id) as members, string_agg(m.role, ', ') as roles
from organizations o left join memberships m on m.org_id = o.id
group by o.name order by o.name;

-- Part 3 — after the tests (A6): one row per document. Expected: exactly 1 job, 1 save step, at most 1 fallback step,
-- 0 delayed steps, 1 extraction (when in review), 1 document_understood event, 0 draft orders, and the job, steps and
-- extraction all in the document's organisation.
select b.original_name as document, b.status,
       (select count(*) from document_jobs j where j.batch_id = b.id) as jobs,
       (select string_agg(distinct j.path, ',') from document_jobs j where j.batch_id = b.id) as path,
       (select count(*) from document_job_steps s join document_jobs j on j.id = s.job_id where j.batch_id = b.id and s.step = 'save_reading') as saves,
       (select count(*) from document_job_steps s join document_jobs j on j.id = s.job_id where j.batch_id = b.id and s.step = 'fallback_read') as fallback_reads,
       (select count(*) from document_job_steps s join document_jobs j on j.id = s.job_id where j.batch_id = b.id and s.step_key = 'delayed') as delayed_steps,
       (select count(*) from extractions e where e.batch_id = b.id) as extractions,
       (select max(e.provider) from extractions e where e.batch_id = b.id) as read_by,
       (select count(*) from audit_events a where a.batch_id = b.id and a.action = 'document_understood') as understood_events,
       (select count(*) from draft_orders d where d.batch_id = b.id) as draft_orders,
       (select count(*) from document_jobs j where j.batch_id = b.id and j.org_id <> b.org_id)
         + (select count(*) from document_job_steps s join document_jobs j on j.id = s.job_id where j.batch_id = b.id and s.org_id <> b.org_id)
         + (select count(*) from extractions e where e.batch_id = b.id and e.org_id <> b.org_id) as rows_in_another_org
from batches b
order by b.created_at;
