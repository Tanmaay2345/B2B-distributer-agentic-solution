-- D-118 (harness Phase 3): a record of every scheduler run of the document job runner.
--
-- ADDITIVE ONLY. Creates one new table; changes, drops and rewrites nothing that exists. Not applied to the live project:
-- run supabase/checks/before-20261114090000.sql first (read-only, every row must be ok), then this file, once, inside one
-- transaction (the file has no BEGIN/COMMIT of its own, so a failure part-way applies nothing). Rollback:
-- supabase/manual/rollback-20261114090000.sql. The schedule itself (pg_cron + pg_net) is NOT created here: it names the
-- app's address and a secret, so it is set up separately with supabase/manual/schedule-document-jobs.sql.
--
--   * job_runner_ticks: one row per dispatch (who triggered it, when, how many steps were claimed, what each ended
--     with, why a run failed). Job and step ids and outcomes only: no organisation, document or reading content.
--     Kept 14 days (the runner deletes older rows itself). Server-only: RLS on, no policy, no client access.

create table public.job_runner_ticks (
  id uuid primary key,
  trigger text not null check (trigger in ('scheduler', 'manual')),
  started_at timestamptz not null,
  finished_at timestamptz not null,
  claimed integer not null check (claimed >= 0),
  outcome text not null check (outcome in ('ok', 'idle', 'error', 'disabled')),
  error_category text,
  -- [{ jobId, step, attempt, outcome }] for the steps this run worked on.
  steps jsonb not null default '[]'::jsonb
);
create index job_runner_ticks_started on public.job_runner_ticks (started_at desc);

alter table public.job_runner_ticks enable row level security;
revoke all on public.job_runner_ticks from anon, authenticated;
