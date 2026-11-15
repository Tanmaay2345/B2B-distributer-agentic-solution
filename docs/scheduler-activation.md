# Scheduler activation (Phase 3) — D-118, D-144

**Status: Production scheduled on 2026-11-15 (Phase 3 Step 7) with `DOCUMENT_JOBS` still off** — one
`document-jobs-tick` job, runs `succeeded`, ticks answer 202 `{"jobs":false}`, health answers 200. Preview: not
configured (shared database, D-070).

Since D-144 the backend moves on by itself only through its scheduler: every minute Supabase pg_cron (with pg_net)
POSTs to `/api/internal/jobs/tick`, which (1) runs the job steps that are due — readings, the Cloud Vision fallback,
the per-section checks, the saves — and (2) advances every agent task following those jobs. No browser, panel or voice
session is needed, and opening a page never runs anything (the status endpoints are read-only). The request that
starts a reading still runs it as far as it can (bounded, D-140); everything after that is the scheduler's.

**Without the scheduler, with `DOCUMENT_JOBS=on`, readings that outlast their first request stop** until a tick
comes. So the scheduler is required before `DOCUMENT_JOBS` is turned on anywhere people use.

## What it needs

| Item | Where | Notes |
|---|---|---|
| Migrations D-117 (`document_jobs`) and D-118 (`job_runner_ticks`) | The environment's database | Pre-checks in `supabase/checks/`, rollbacks in `supabase/manual/`; with approval |
| `DOCUMENT_JOBS=on` | Vercel env of that environment | Turns on jobs and the job tick |
| `JOB_RUNNER_SECRET` | Vercel env (Sensitive), **and** Supabase Vault as `job_runner_secret` (added on the dashboard's Vault page) | Random, at least 32 characters (e.g. `openssl rand -base64 48`); the same value in both; never in chat or in any SQL text. Vercel cannot show a Sensitive value again, so keep it until it is in Vault |
| pg_cron and pg_net | The Supabase project | Rows 4–5 of `supabase/checks/before-20261114090000.sql` must be `ok` |
| The app's address | The schedule script | Production: `https://b2-b-distributer-agentic-solution.vercel.app`; Preview: its address plus a Protection Bypass for Automation secret (Vercel → Settings → Deployment Protection), never by turning protection off |

Vercel Cron is not used: on the Hobby plan it runs at most once a day, and it sends GET requests (the tick accepts POST only).

## Steps (each with approval, in Phase 3)

1. Apply the migrations to the target database (pre-check first; one transaction each).
2. Set `JOB_RUNNER_SECRET` (Sensitive) in that environment; deploy. `DOCUMENT_JOBS=on` may come later (Production:
   Phase 4); with it off each tick answers 202 `{"jobs":false}` and does nothing.
3. Check the endpoint is reachable and protected: a POST to `/api/internal/jobs/tick` **without** the secret must
   answer `401` (a `404` means the secret is not set there).
4. Add the same value to Supabase Vault as `job_runner_secret` on the dashboard's Vault page (never in SQL). Then, in
   the target project's SQL editor (check the project ref), run `supabase/manual/schedule-document-jobs.sql` with its
   one placeholder, the address, replaced. It refuses if the secret is missing or short or another job already calls
   the tick, and is safe to run again (one job, never two).
5. Verify (read-only), after two or three minutes:
   - `select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;` — `succeeded`;
   - `select status_code, created from net._http_response order by created desc limit 5;` — `202`;
   - `select trigger, started_at, claimed, outcome from public.job_runner_ticks order by started_at desc limit 5;` — one per minute;
   - `POST /api/internal/jobs/health` with the bearer secret → `200` (`503` means the scheduler stopped or work is backing up).
6. Monitor: the health endpoint (an uptime monitor can poll it) and log lines starting `ALERT document-jobs`.

## Preview and Production share one database today (D-070)

pg_cron is installed per database. While they share one, schedule ONE environment only; its runners claim only their
own scope's jobs (`runner_scope`) and its tick advances only its own scope's agent tasks (`following.scope`, D-144), so
a Preview tick never reads or moves a Production document or task. Separate databases (M9) remove this limit.

## Rollback

Pause: `select cron.alter_job(jobid, active := false) from cron.job where jobname = 'document-jobs-tick';`.
`supabase/manual/unschedule-document-jobs.sql` stops the schedule and removes the secrets from Vault (safe to rerun). Jobs and tasks
stay as they are; readings started afterwards still run in their own request. Turning `DOCUMENT_JOBS` off returns
readings to the inline path (D-139: the Cloud Vision fallback works there too).
