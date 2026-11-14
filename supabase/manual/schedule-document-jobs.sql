-- D-118: the document job scheduler on Supabase (pg_cron + pg_net). NOT a migration and NOT applied automatically.
-- Run it yourself, once per environment, after:
--   1. supabase/checks/before-20261114090000.sql shows ok (rows 4–5: pg_cron and pg_net available);
--   2. the D-117 and D-118 migrations are applied;
--   3. the app has JOB_RUNNER_SECRET (a random value of at least 32 characters) and DOCUMENT_JOBS=on in that
--      environment, and is deployed with D-118.
-- Replace the two placeholders below before running. The secret is stored in Supabase Vault, so it never appears in the
-- schedule's text (cron.job). Correction (D-129 review, Supabase docs "Scheduling Edge Functions", read 2026-11-14):
-- pg_net writes the decrypted header into net.http_request_queue until the request is sent, and any database role that
-- can log in can read it there for that moment; keep log-in roles to the project's own, and rotate the secret if one
-- is ever shared. The address must be the environment's own (Production domain, or a Preview address with a protection
-- bypass, see DESIGN.md D-118).
--
-- What runs: every minute, one HTTPS POST to /api/internal/jobs/tick with the secret. The endpoint answers at once
-- (202) and works through at most a few due job steps in the background; with nothing due it does one small query.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ⚠ Preview and Production share this Supabase database (D-070). Everything below is installed once per DATABASE, not
-- per deployment: schedule ONE environment at a time. Its runners claim only their own jobs (runner_scope), so a
-- Preview schedule never reads a Production document, but the tick request goes to exactly one address.

select vault.create_secret('REPLACE_WITH_JOB_RUNNER_SECRET', 'job_runner_secret', 'D-118: bearer secret for /api/internal/jobs/tick');
-- Preview only (Vercel Deployment Protection is on for previews): also store the project's "Protection Bypass for
-- Automation" secret, and uncomment the x-vercel-protection-bypass header below.
-- select vault.create_secret('REPLACE_WITH_VERCEL_BYPASS_SECRET', 'vercel_protection_bypass', 'D-118: Preview only');

select cron.schedule(
  'document-jobs-tick',
  '* * * * *',
  $$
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
  $$
);

-- Monitoring (D-129): POST <app>/api/internal/jobs/health with the same bearer secret answers 200 when the scheduler
-- keeps up and 503 when it has stopped or work is backing up (an uptime monitor can watch it); every run that finds a
-- backlog also logs a line starting "ALERT document-jobs".
-- Afterwards, to see it working (read-only):
--   select jobid, schedule, active from cron.job where jobname = 'document-jobs-tick';
--   select status, return_message, start_time from cron.job_run_details order by start_time desc limit 10;
--   select status_code, created from net._http_response order by created desc limit 10;
--   select trigger, started_at, claimed, outcome, error_category from public.job_runner_ticks order by started_at desc limit 10;
