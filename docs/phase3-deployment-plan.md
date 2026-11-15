# Phase 3 — Production deployment plan (EXECUTED 2026-11-15; results in section 8a)

Deploys the integrated system (Phases 1–2: the job harness, the immediate Cloud Vision fallback, the scheduler-driven
agent, the voice ↔ backend integration) to Production without disturbing existing data or behaviour. All eight steps
ran on 2026-11-15, each with its own approval; section 8a records what was found. Every step marked **[approval]** needs your explicit go-ahead at that moment; steps marked **[you]** need your
accounts.

**Phase boundary (revised 2026-11-15).** Phase 3 deploys and configures, and ends with the scheduler ready and
`DOCUMENT_JOBS` still **off**. Turning jobs on, uploading any document (synthetic included) and every end-to-end test
belong to Phase 4 (section 9). Throughout both phases: LIVE_DRAFTS and existing customer data are not touched, no order
is finalised without a person's approval, each external action has its own approval, and no secret appears in chat
or logs.

## 0. Starting point (verified 2026-11-14)

| Item | State |
|---|---|
| Branch | `phase3-merge`, 22 commits ahead of `origin/phase3-merge`, last `e58fbba` (Phase 2); nothing pushed |
| Production | serving `b336dca` (D-119), all new flags off; database `bfzpkeodgqlqelrsvdoi` (confirm in its dashboard) |
| Preview | shares Production's database, Gemini key and Gnani key (D-070); a separate Preview project is blocked on your Supabase account choice |
| Deploys | Git pushes create BLOCKED deployments (commit author not verified); builds start only through the Vercel API pinned to a commit |
| Function limit | Hobby, Fluid Compute on, 300 s (verified by you) |
| Uncommitted | the provider-key guard (to commit separately), the audit report's Vercel note, the four excluded files |

## 1. Configuration: Preview vs Production

| Setting | Production | Preview (branch `phase3-merge` only) | Notes |
|---|---|---|---|
| `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `NEXT_PUBLIC_SUPABASE_*` | unchanged | the separate Preview project's, once it exists (`docs/preview-database.md`); until then shared with Production | Secrets: you enter them |
| `PRODUCTION_SUPABASE_REF` | not set | Production's ref | Preview refuses to start on Production's database |
| `PERSISTENCE`, `AUTH_MODE` | `supabase` (unchanged) | `supabase` | |
| `EXTRACTION_PROVIDER` | `gemini` (unchanged) | `gemini` | |
| `GEMINI_API_KEY` | unchanged (Production's) | a separate test key (branch-specific) | Never shared once Preview has its own |
| `GEMINI_MODEL` | `gemini-3.5-flash` (unchanged; retired name answered by 3.6-flash, priced as such) | same | Changing the model is a separate decision |
| `DOCUMENT_JOBS` | **off throughout Phase 3**; turned on in Phase 4 under controlled conditions | `on` only with its own database and scheduler; **off while it shares Production's** | Jobs need the migrations and the scheduler |
| `JOB_RUNNER_SECRET` | new, ≥ 32 random characters, Sensitive | a different one, if Preview gets a scheduler | Same value in Supabase Vault (schedule script) |
| `JOB_RUNNER_SCOPE` | unset (`VERCEL_ENV` → `production`) | unset (→ `preview`) | Each scheduler touches only its own scope |
| `FALLBACK_READER` | `cloud-vision` | `cloud-vision` (with the test key) | Works with or without jobs (D-139) |
| `GOOGLE_CLOUD_VISION_API_KEY` | a Production key: its own Google Cloud project, billing, API restricted to Vision, budget alert | the test key | You create and enter both |
| `OCR_MIN_CONFIDENCE` | unset (0.85) | unset | |
| `JOB_SECTION_CHECKS` | unset (`fallback`) | unset | `all` adds 2 steps per retailer to Gemini readings |
| `READER_TEST_FAULTS` | **never** (refused by code in Production anyway) | `on` only for the M9 verification | |
| `LIVE_DRAFTS` | **off** (its migration is not applied) | off | Separate decision |
| `SPEECH_PROVIDER`, `GNANI_*`, `TTS_PROVIDER` | unchanged (Gnani Prisma v3.0, `hi-IN,en-IN`, transliterate; Gnani voice) | same; ideally a separate Gnani key | Voice already live; Phase 2 adds no Gnani setting |
| `TTS_STREAMING` | off (unchanged) | off | |
| `PRODUCTION_DEMO_SESSION` / `PREVIEW_DEMO_SESSION` | unchanged (synthetic org A, paid reading refused) | unchanged | |

## 2. Database (Production) — additive only

| Migration | Applied in Production? | Action |
|---|---|---|
| `20261022120000_initial_schema` | yes | none |
| `20261023090000_agent_tasks_value_check` | yes (agent tasks run in Production) | none — **confirm with the read-only status first** |
| `20261105120000_reading_reservations` | yes (D-085 deployment) | none — confirm |
| `20261113120000_document_jobs` (D-117) | **no** | apply: creates `document_jobs`, `document_job_steps`; changes no existing table |
| `20261114090000_job_runner_ticks` (D-118) | **no** | apply: creates `job_runner_ticks` |
| `20261114120000_live_drafts` (D-120) | no | **do not apply** (`LIVE_DRAFTS` stays off) |

Each: its read-only pre-check (`supabase/checks/before-<ts>.sql`, every row `ok`), then the file in one transaction,
then the read-only status. Rehearsed on Production-shaped databases (`jobs-migration-safety`, `ticks-migration-safety`
tests). Rollback scripts: `supabase/manual/rollback-<ts>.sql` (drop only the new tables; safe once `DOCUMENT_JOBS` is off).

## 3. Phase 3 sequence (Production) — `DOCUMENT_JOBS` stays off throughout

1. **[approval]** Commit the pending provider-key guard separately (local).
2. **[approval]** Push `phase3-merge` (no force). Expect the BLOCKED Git deployment; it deploys nothing.
3. **[approval]** Read-only migration status on Production (`scripts/migration-status.ts` with Production's
   `DATABASE_URL`; catalog only). Stop if it differs from section 2.
4. **[approval]** Apply D-117 then D-118 to Production (pre-check → one transaction → status).
   Existing code ignores the new tables; nothing changes for users.
5. **[you + approval]** Vercel Production env: add `JOB_RUNNER_SECRET` (Sensitive). Provider credentials: the
   Production Cloud Vision key (`GOOGLE_CLOUD_VISION_API_KEY`, its own Google Cloud project with billing, restricted to
   Vision, budget alert) and `FALLBACK_READER=cloud-vision`; Gemini and Gnani settings stay as they are.
   **`DOCUMENT_JOBS` is not set.**
6. **[approval]** Deploy Production pinned to the reviewed commit (Vercel API, `target: production`). With jobs off,
   readings run inline as today, with the Phase 1–2 fixes (including the immediate Cloud Vision fallback, D-139, if
   step 5 set it). Checks, without uploading anything: the deployment is READY on the commit; the site and the sign-in
   page load; Vercel's runtime logs show no errors.
7. **[you + approval]** Schedule the tick: you add the same secret to Supabase Vault as `job_runner_secret` on the
   dashboard's Vault page (never in SQL); then `supabase/manual/schedule-document-jobs.sql` runs against Production
   (address `https://b2-b-distributer-agentic-solution.vercel.app`). With jobs off the tick does nothing and records
   nothing.
8. **[approval]** Verify the scheduler is ready, read-only: a POST to `/api/internal/jobs/tick` **without** the secret
   answers 401 (endpoint configured, refuses strangers); `cron.job_run_details` shows `succeeded` each minute;
   `net._http_response` shows 202 (the app accepted the scheduler's secret); `POST /api/internal/jobs/health` with the
   secret answers 200 (no waiting work). `job_runner_ticks` stays empty — expected with jobs off (Phase 4 checks it).

Phase 3 ends here: integrated code deployed, job tables present, credentials configured, scheduler running and
authenticated, `DOCUMENT_JOBS` off, no document uploaded.

Preview, when its own database exists (M9): the same sequence against the Preview project, with
`npm run migrations:apply:preview`, a Preview `JOB_RUNNER_SECRET`, and a protection-bypass secret for its scheduler.
Until then, Preview gets no jobs and no scheduler (one database, one schedule).

## 4. Authentication and organisation isolation

- Sign-in (Supabase Auth), memberships and RLS on every table are unchanged; every API derives the organisation from
  the session; another organisation's task, document or job answers 404.
- The job runner re-checks the document's organisation on every step; the scheduler advances each agent task as its own
  owner through the organisation-scoped service; jobs and following tasks carry the environment scope, so a Preview
  scheduler never touches Production work (and vice versa) even on a shared database.
- The scheduler endpoints need the bearer secret (constant-time check, POST only, 404 without a configured secret).
- Human approval stays mandatory; nothing is approved by the agent, the scheduler or the voice layer.

## 5. Rollback (fastest first)

| Problem | Rollback | Data effect |
|---|---|---|
| The new deployment misbehaves | Vercel: promote the previous Production deployment (`b336dca`) | None: old code ignores the new tables |
| Jobs misbehave | `DOCUMENT_JOBS` off, redeploy | In-flight readings: shown as stuck after the stale limit, then Retry (inline path) |
| The scheduler misbehaves | `supabase/manual/unschedule-document-jobs.sql` | Jobs wait; new readings still run in their own request |
| Cloud Vision misbehaves | `FALLBACK_READER` unset, redeploy | Gemini failures are saved as failures again |
| Migrations must go | rollback scripts, only after jobs are off | Drops job records only |

## 6. Monitoring, logs and failure recovery

- **Health:** `POST /api/internal/jobs/health` (bearer secret): 200 when ticks keep up, 503 when they stop or work
  backs up — for an uptime monitor.
- **Metrics:** `POST /api/internal/jobs/metrics` (bearer secret): jobs by status, step times, retries, provider failure
  rates, queue wait, estimated cost; alerts listed.
- **Logs (Vercel):** lines starting `ALERT document-jobs` (backlog, provider failure rate, provider configuration
  faults, metrics alerts).
- **Supabase:** `cron.job_run_details`, `net._http_response`, `job_runner_ticks`.
- **Costs:** Google Cloud budget alerts (Cloud Vision), the Gemini usage page, Gnani credits; the app's own reading and
  voice caps stay in force.
- **Recovery:** expired leases are taken over by the next tick; a crashed request's step is retried (bounded attempts);
  a temporary Gemini failure goes to Cloud Vision at once; a configuration fault is alerted, never retried; a document
  left stuck can be retried by the person; agent tasks resume from their stored state.

## 7. What you will need to do or approve in Phase 3, in order

1. Approve committing the key guard; approve the push.
2. Approve the read-only Production migration status, then the two migrations.
3. Create the Production Cloud Vision key (separate Google Cloud project, billing, restriction, budget); generate
   `JOB_RUNNER_SECRET`; enter both, and `FALLBACK_READER`, in Vercel (Production only).
4. Approve the Production deployment (jobs off).
5. Run the schedule script in the SQL editor; approve the read-only scheduler checks.

## 8. Phase 3 approval checklist (revised 2026-11-15)

Each action runs only after the approval named in its last column, given in chat at that moment. All eight ran on 2026-11-15 (section 8a).
`DOCUMENT_JOBS` stays off and no document is uploaded at any step.

| # | Action | Risk | Rollback | Approval needed |
|---|---|---|---|---|
| 1 | Commit the provider-key guard locally (separate commit: `scripts/real-provider-check.ts`, `src/eval/real-provider-plan.ts` and its test, its D-142 edit in `DESIGN.md`; plus the audit report's Vercel note) | None to the app: local test tooling only, not deployed | `git revert` of that commit | "Commit the key guard" |
| 2 | Push `phase3-merge` (23 commits with #1), no force | Code reaches GitHub (private repo). Vercel makes a BLOCKED Preview deployment, deploying nothing; no CI; no linked Supabase project, so no migration runs | Push a revert commit (never rewrite history) | "Push" |
| 3 | Read-only migration status on Production (catalog only) | Reads Production's catalog; writes nothing | — | "Read Production's migration status" |
| 4 | Apply D-117 `document_jobs` then D-118 `job_runner_ticks` (pre-check → one transaction each → status). Not LIVE_DRAFTS | Three empty tables with RLS and indexes; a very brief lock on `organizations` and `batches` while foreign keys are added; no existing row read or changed; old code ignores the tables | `rollback-20261114090000.sql`, then `rollback-20261113120000.sql` | "Apply the two Production migrations" |
| 5 | Vercel Production env: `JOB_RUNNER_SECRET`, `GOOGLE_CLOUD_VISION_API_KEY` (you enter both, Sensitive), `FALLBACK_READER=cloud-vision`. `DOCUMENT_JOBS` not set | Values handled by you only. Once deployed, a Gemini failure on a real upload is read by Cloud Vision (paid per page, budget alert set) | Remove the variables, redeploy | "Add the Production variables" |
| 6 | Deploy Production pinned to the reviewed commit, jobs off; checks without uploading | New code live; readings inline as today plus the Phase 1–2 fixes | Promote the previous deployment (`b336dca`) | "Deploy Production" |
| 7 | Schedule pg_cron (you run the script; I can prepare its text with the address filled in and the secret left for you to type) | One authenticated POST a minute; with jobs off it does nothing and records nothing | `unschedule-document-jobs.sql` | "Schedule the tick" |
| 8 | Read-only scheduler checks: 401 without the secret; cron runs `succeeded`; responses 202; health 200 | None (reads, and one refused POST) | — | "Verify the scheduler" |

## 8a. Results (2026-11-15)

| # | Result |
|---|---|
| 1–2 | Key guard committed as `6c5c0e0`; `phase3-merge` pushed (no force); the Git deployment BLOCKED as expected |
| 3 | Production status: the first three migrations applied, D-117 and D-118 not |
| 4 | D-117 and D-118 applied (pre-checks ok, one transaction each); new tables RLS on, 0 rows; LIVE_DRAFTS absent |
| 5 | `JOB_RUNNER_SECRET`, `GOOGLE_CLOUD_VISION_API_KEY`, `FALLBACK_READER` added (Production, Sensitive); `DOCUMENT_JOBS`, `LIVE_DRAFTS`, `READER_TEST_FAULTS`, `JOB_SECTION_CHECKS`, `TTS_STREAMING`, `JOB_RUNNER_SCOPE` unset (checked by name) |
| 6 | `6c5c0e0` deployed via the Vercel API: `dpl_21poFyge8mBHzNT3vtvb3abdXxbo` READY, aliased to the Production domain; pages and the demo workspace load; no runtime or console errors. Previous deployment for rollback: `b336dca` (`dpl_7XwTzmNom1aDCKp4gLMxh15aGYdZ`) |
| 7 | Vault `job_runner_secret` added by the user (64 characters; Vercel cannot reveal a Sensitive value, so no automated transfer); the reviewed safe-to-rerun script created pg_cron 1.6.4, pg_net 0.20.4 and exactly one job, `document-jobs-tick` every minute, with no secret in its text (`log_statement` is `ddl`) |
| 8 | Tick and health without the secret: 401 (GET: 405). First three runs `succeeded`, each 202 `{"ok":true,"data":{"accepted":true,"jobs":false}}`; `job_runner_ticks` 0, `document_jobs` 0; health with the secret (one request sent by pg_net from Vault): 200 `{"ok":true,"data":{"jobs":false}}` |

Still to confirm by a person: signing in on Production (passwords are entered by you only). Phase 3 ends with
`DOCUMENT_JOBS` off and no document uploaded.

## 9. Phase 4 (after Phase 3 is accepted; planned separately, each step with its own approval)

1. Enable `DOCUMENT_JOBS` under controlled conditions (redeploy the same commit; watch ticks, health and logs).
2. Run the synthetic-organisation Production tests (you sign in as `SYNTHETIC TEST — Distributor A`; synthetic slips
   only; nothing approved unless a test is explicitly about approval, and then only synthetic drafts).
3. The complete document-to-database workflow: upload → job → steps → saved review state → retailer-wise drafts at the
   person's approval.
4. Gemini and the Cloud Vision fallback (the Preview-only fault switch is refused in Production; Production tests rely
   on natural conditions or on the M9 Preview verification).
5. Gnani voice: commands, progress narration, clarification questions, interruptions and resumption.
6. Retailer-wise separation, database persistence, concurrency, retries and recovery.
7. Fix failures and rerun the relevant tests.
