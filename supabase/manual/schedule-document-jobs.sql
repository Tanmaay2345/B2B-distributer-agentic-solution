-- D-118 / D-129: the document job scheduler on Supabase (pg_cron + pg_net). NOT a migration and NOT applied
-- automatically. Run once per environment, in that project's SQL editor (check the project ref first), after:
--   1. supabase/checks/before-20261114090000.sql shows ok (rows 4-5: pg_cron and pg_net available);
--   2. the D-117 and D-118 migrations are applied;
--   3. the app has JOB_RUNNER_SECRET (random, at least 32 characters, Sensitive) in that environment and is deployed;
--   4. the SAME value is stored in Supabase Vault as job_runner_secret, added through the dashboard's Vault page
--      (Integrations -> Vault). Never type the secret into this script or any SQL: the SQL editor keeps its history,
--      and statement logging may record it.
-- DOCUMENT_JOBS may be off: each tick then answers 202 {"jobs":false} and runs and records nothing (Phase 3, D-144).
--
-- Replace the ONE placeholder, REPLACE_WITH_APP_ORIGIN (Production: https://b2-b-distributer-agentic-solution.vercel.app).
-- Safe to run more than once: it leaves exactly one job named document-jobs-tick, and refuses before scheduling
-- anything if the secret is missing or short, or if another job already calls the tick endpoint.
--
-- The secret is read from Vault at each run, so it never appears in cron.job or cron.job_run_details. Correction
-- (D-129 review, Supabase docs "Scheduling Edge Functions", read 2026-11-14): pg_net holds the built header in
-- net.http_request_queue until the request is sent, readable for that moment by any role that can log in; keep
-- log-in roles to the project's own, and rotate the secret if one is ever shared.
--
-- Preview only (Vercel Deployment Protection is on for previews): also add the project's "Protection Bypass for
-- Automation" secret to Vault as vercel_protection_bypass (dashboard) and uncomment the header line below. Never turn
-- protection off. Preview and Production share one database today (D-070): schedule ONE environment at a time.
--
-- Used for Production on 2026-11-15 (Phase 3 Step 7): first runs succeeded, 202 {"jobs":false}.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Guards: stop before scheduling anything if the secret is missing or too short, or if another job already
-- calls the tick endpoint under a different name.
do $guard$
declare
  secret_len int;
  others text;
begin
  select length(decrypted_secret) into secret_len from vault.decrypted_secrets where name = 'job_runner_secret';
  if secret_len is null then
    raise exception 'Vault secret job_runner_secret is missing. Add it on the Vault page first. Nothing scheduled.';
  elsif secret_len < 32 then
    raise exception 'Vault secret job_runner_secret is shorter than 32 characters (the app would answer 401). Nothing scheduled.';
  end if;
  select string_agg(jobname || ' (id ' || jobid || ')', ', ') into others
    from cron.job where command ilike '%/api/internal/jobs/tick%' and jobname is distinct from 'document-jobs-tick';
  if others is not null then
    raise exception 'Another cron job already calls the tick endpoint: %. Nothing scheduled.', others;
  end if;
end
$guard$;

-- Replace, never duplicate: drop any earlier job of this name, then create it.
select cron.unschedule(jobid) from cron.job where jobname = 'document-jobs-tick';

select cron.schedule(
  'document-jobs-tick',
  '* * * * *',
  $cmd$
  select net.http_post(
    url := 'REPLACE_WITH_APP_ORIGIN/api/internal/jobs/tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'job_runner_secret')
      -- , 'x-vercel-protection-bypass', (select decrypted_secret from vault.decrypted_secrets where name = 'vercel_protection_bypass')
    ),
    body := '{"trigger":"scheduler"}'::jsonb,
    timeout_milliseconds := 10000
  );
  $cmd$
);

-- Result: exactly one row is expected.
select jobid, jobname, schedule, active from cron.job where command ilike '%/api/internal/jobs/tick%';

-- Afterwards (read-only, after 2-3 minutes):
--   select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;  -- succeeded
--   select status_code, content, created from net._http_response order by created desc limit 5;         -- 202
--   select trigger, started_at, claimed, outcome from public.job_runner_ticks order by started_at desc limit 5;
--     (one per minute with DOCUMENT_JOBS=on; empty while it is off)
-- Pause without removing: select cron.alter_job(jobid, active := false) from cron.job where jobname = 'document-jobs-tick';
-- Monitoring (D-129): POST <app>/api/internal/jobs/health with the bearer secret answers 200 when the scheduler keeps
-- up and 503 when it has stopped or work is backing up; a run that finds a backlog logs "ALERT document-jobs".
