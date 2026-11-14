# Separate Preview database (D-070)

**Status:** prepared, not carried out (M9 additions at the end). Nothing below has been run. No data is moved, copied or deleted by any step.

## Why

Today Vercel's Preview and Production share one Supabase project. `DATABASE_URL`, `SUPABASE_URL` and
`SUPABASE_SECRET_KEY` are each **one** Vercel entry set for *Production and Preview*. A Preview deployment
therefore reads and writes Production's tables, sign-ins (Supabase Auth) and stored documents (Storage bucket
`documents`). Test uploads made on Preview are stored there too (e.g. a WhatsApp image uploaded on Preview on
2026-11-03).

## Target

| | Production | Preview |
|---|---|---|
| Supabase project | the current one (local `.env.local` points to `bfzpkeodgqlqelrsvdoi`; confirm it is Production's in the dashboard) | a **new** project, e.g. `kirana-preview` |
| Data | unchanged | empty schema + synthetic test accounts only |
| Vercel variables | existing values, target narrowed to **Production** | new values, target **Preview** |
| Guard | none | `PRODUCTION_SUPABASE_REF=<Production ref>`: Preview refuses to start on the Production project |

## Steps (each needs your go-ahead; the ones marked **you** need your accounts)

1. **You — create the project.** Supabase dashboard → New project (same organisation, region close to the
   Production project's, a new database password kept in your password manager). The free plan allows two active
   projects. Note the new **project ref** (Project Settings → General → Project ID).

2. **You (or Claude with your approval) — apply the schema to the NEW project only.** In the new project's SQL
   editor run, in this order:
   1. `supabase/migrations/20261022120000_initial_schema.sql` (tables, Row Level Security, policies, the private
      `documents` bucket)
   2. `supabase/migrations/20261023090000_agent_tasks_value_check.sql`

   Both only create objects; on an empty project nothing can be lost. Check the SQL editor's project name before
   running. **Never run them against Production** (they are already applied there).

3. **Local settings for the new project.** Copy `.env.preview.example` to `.env.preview.local` (git-ignored) and fill
   in the NEW project's values (Connect → Transaction pooler for `DATABASE_URL`; API keys page for the keys), plus
   `PRODUCTION_SUPABASE_REF` = the Production ref.

4. **Read-only check.** `npm run check:supabase:preview` — confirms the settings belong to one project that is
   **not** Production, the schema and RLS are there, the bucket exists, and the publishable key cannot read data.
   Expected at this point: everything ✓ except "no distributor account yet".

5. **Synthetic accounts (writes to the NEW project only).**
   `npm run supabase:synthetic-accounts:preview -- --allow-write` — creates two SYNTHETIC TEST organisations and
   users; refuses if any non-synthetic organisation exists. Sign-in details go to
   `.env.supabase-preview-test.local` (git-ignored), so the Production test file is untouched. Run step 4 again:
   all ✓.

6. **Vercel variables (configuration change; with your approval).**
   - Narrow `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (currently Production + Preview) to
     **Production only**. Production's values do not change.
   - Add Preview-only `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY` with the new project's values.
   - Change the existing Preview-only `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` to the
     new project's values.
   - Change Preview's `PREVIEW_DEMO_SESSION` to a synthetic account created in step 5.
   - Add Preview-only `PRODUCTION_SUPABASE_REF` = the Production ref.

7. **Redeploy Preview only**, then verify: Preview opens, its document list is empty or synthetic-only, an
   upload on Preview does **not** appear on Production, and Production still shows its documents. Production
   needs no redeploy (its variables keep their values).

## What protects Production

- `PRODUCTION_SUPABASE_REF` (step 6): a Preview deployment whose database or Supabase URL is the Production project
  answers 503 NOT_CONFIGURED instead of writing to it. It also refuses a half-switched Preview (database on one
  project, sign-in on another). It has no effect on Production. (`src/server/supabase-project.ts`)
- The setup scripts refuse to add test users where non-synthetic organisations exist, and keep their own
  sign-in file.

## Undo

Before step 6 nothing deployed has changed: delete the new project if unwanted. After step 6: set Preview's three
server variables back to Production's values (or re-add Preview to the original entries' targets), remove
`PRODUCTION_SUPABASE_REF`, redeploy Preview.

## Not covered

- Data already created by Preview in the Production project (test uploads, demo edits) stays where it is. Moving or
  deleting it is a separate decision.
- Supabase branching (a paid feature) would be an alternative to step 1–2; not needed for this plan.

## M9: document jobs and the immediate fallback in Preview (D-137, D-138)

The steps above, extended for M9. **Nothing here has been run.** Each write step needs the go-ahead.

**Schema of the NEW project** (SQL editor of the new project, after checking its name; each file in one
transaction; run its `supabase/checks/before-<timestamp>.sql` first where one exists — every row must show `ok`):

1. `20261022120000_initial_schema.sql`
2. `20261023090000_agent_tasks_value_check.sql`
3. `20261105120000_reading_reservations.sql`
4. `20261113120000_document_jobs.sql`
5. `20261114090000_job_runner_ticks.sql`

Not `20261114120000_live_drafts.sql` (`LIVE_DRAFTS` stays off). Then run part 1 of
`supabase/checks/preview-m9-verify.sql` in the same editor: every row `ok`.

**Local checks, with the new project named explicitly** (`<ref>` = the new project's ref):

- `npm run check:supabase:preview -- --expect-ref <ref>` — read-only. It refuses *before connecting* unless
  `PRODUCTION_SUPABASE_REF` is set, `<ref>` is not Production, and `DATABASE_URL`, `SUPABASE_URL` and
  `NEXT_PUBLIC_SUPABASE_URL` all point to `<ref>` (a value left in your shell overrides `.env.preview.local`, so it
  is caught here). It then also checks the reservation, job and tick tables and their RLS, reports whether the
  LIVE_DRAFTS tables exist, and fails on any non-synthetic organisation.
- `npm run supabase:synthetic-accounts:preview -- --allow-write --expect-ref <ref>` — **writes** two SYNTHETIC TEST
  organisations and users to `<ref>` only. Same gate before connecting; refuses if any non-synthetic organisation
  exists; refuses to write the Production sign-in file; sign-ins go to `.env.supabase-preview-test.local`
  (git-ignored, mode 600, passwords never printed). Re-running it re-uses the same accounts.
- Then part 2 of `preview-m9-verify.sql` (two synthetic organisations, one owner each), and the check again.

**After the tests:** part 3 of `preview-m9-verify.sql` — one row per document: 1 job, 1 save, at most 1 fallback
read, 0 delayed steps, 1 extraction, 1 `document_understood`, 0 draft orders (unless a person approved), 0 rows in
another organisation.

**Cleanup.** No script deletes anything: the audit trail is append-only by design, and deleting rows one by one is
where mistakes happen. Cleanup is at the project level, in this order: remove the Preview branch variables in
Vercel (Preview stops using the project at its next deployment); redeploy Preview; then delete the Preview Supabase
project in its dashboard (Settings → General → Delete project), after checking its name. Locally, delete
`.env.preview.local` and `.env.supabase-preview-test.local`. Production is not involved in any step.
