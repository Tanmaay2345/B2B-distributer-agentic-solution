# Separate Preview database (D-070)

**Status:** prepared, not carried out. Nothing below has been run. No data is moved, copied or deleted by any step.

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
