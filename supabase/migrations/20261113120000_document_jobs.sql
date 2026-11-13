-- D-117 (harness Phase 2): durable document jobs and their steps.
--
-- ADDITIVE ONLY. Creates two new tables; changes, drops and rewrites nothing that exists. Code from before D-117 never
-- reads them, and with DOCUMENT_JOBS unset the new code does not write them either. Not applied to the live project:
-- run supabase/checks/before-20261113120000.sql first (read-only, every row must be ok), then this file, once, inside one
-- transaction (like 20261105120000: the file has no BEGIN/COMMIT of its own, so a failure part-way applies nothing). Rollback: supabase/manual/rollback-20261113120000.sql.
--
--   * document_jobs: one attempt to turn an uploaded document into a reviewable reading. At most one ACTIVE job per
--     document (unique partial index), so two requests can never run two readings of one document. The job keeps the
--     document's D-115 claim id (batch_claim_id): only this job may save a reading on that claim.
--   * document_job_steps: the job's steps (read_document, save_reading), one row per step, with the worker's claim id
--     and lease. A worker writes a step only while it holds the claim; an expired lease lets another worker take over
--     with a new claim id, after which the old worker's writes are refused (fencing).
-- Only the server's database role writes; members of the organisation may read (RLS), like batches.


create table public.document_jobs (
  id uuid primary key,
  org_id uuid not null references public.organizations (id),
  batch_id uuid not null references public.batches (id) on delete cascade,
  status text not null check (status in ('queued', 'running', 'needs_review', 'failed', 'cancelled', 'superseded')),
  failure_category text,
  batch_claim_id text not null,
  created_by text not null,
  -- Which deployment's runners may work on the job (D-118): production, preview or development. Preview and Production
  -- share this database (D-070), so a runner claims only jobs of its own scope and never reads another one's documents.
  runner_scope text not null check (runner_scope ~ '^[a-z][a-z0-9-]{0,39}$'),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  -- Server-derived context for paid reading on a retry after a crash: demo flag and the keyed client/network hashes
  -- already stored in reading_reservations (never a raw address), or the signed-in user's id.
  quota_context jsonb not null,
  policy_version integer not null check (policy_version > 0),
  -- D-121: the path the job is on; it changes once, from primary (Gemini) to fallback, never back.
  path text not null default 'primary' check (path in ('primary', 'fallback'))
);
create unique index document_jobs_one_active on public.document_jobs (batch_id) where status in ('queued', 'running');
create index document_jobs_batch on public.document_jobs (batch_id, created_at desc);
create index document_jobs_org on public.document_jobs (org_id, created_at desc);
create index document_jobs_scope_active on public.document_jobs (runner_scope) where status in ('queued', 'running');

create table public.document_job_steps (
  id uuid primary key,
  job_id uuid not null references public.document_jobs (id) on delete cascade,
  org_id uuid not null references public.organizations (id),
  step text not null check (step in ('read_document', 'fallback_read', 'identify_retailer', 'recognise_products', 'consolidate', 'save_reading')),
  -- D-121: one instance of a step per key (a retailer section for per-section agents, 'delayed' for the delayed read).
  step_key text not null default '' check (char_length(step_key) <= 80),
  seq integer not null check (seq > 0),
  -- D-121: the steps that must have succeeded before this one may be claimed.
  depends_on uuid[] not null default '{}',
  status text not null check (status in ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  attempt integer not null default 0 check (attempt >= 0),
  max_attempts integer not null check (max_attempts > 0),
  claim_id uuid,
  lease_until timestamptz,
  next_run_at timestamptz not null,
  started_at timestamptz,
  finished_at timestamptz,
  input jsonb not null default '{}'::jsonb,
  output jsonb,
  output_schema text,
  error_category text,
  error_message text check (error_message is null or char_length(error_message) <= 500),
  -- One entry per attempt (claim, start, end, outcome): the step's execution log.
  history jsonb not null default '[]'::jsonb,
  unique (job_id, step, step_key),
  check ((status = 'running') = (claim_id is not null and lease_until is not null))
);
create index document_job_steps_due on public.document_job_steps (next_run_at) where status = 'pending';
create index document_job_steps_leases on public.document_job_steps (lease_until) where status = 'running';

alter table public.document_jobs enable row level security;
alter table public.document_job_steps enable row level security;
create policy "members read document jobs" on public.document_jobs
  for select to authenticated using ((select app_private.is_member(org_id)));
create policy "members read document job steps" on public.document_job_steps
  for select to authenticated using ((select app_private.is_member(org_id)));
revoke insert, update, delete, truncate on public.document_jobs, public.document_job_steps from anon, authenticated;
revoke all on public.document_jobs, public.document_job_steps from anon;

