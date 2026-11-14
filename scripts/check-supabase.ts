/**
 * Read-only check of the Supabase connection (DESIGN.md §E.18):  npm run check:supabase
 *
 * Uses .env.local (or, for the separate Preview project, .env.preview.local via `npm run check:supabase:preview`). Verifies, without changing anything and without printing any secret:
 *   1. the settings the app needs are present and consistent;
 *   2. DATABASE_URL connects, and the schema from supabase/migrations is there (tables, RLS, policies);
 *   3. SUPABASE_SECRET_KEY works for Storage and the private `documents` bucket exists;
 *   4. the publishable key reaches Supabase Auth, and cannot read application data on its own (RLS/grants);
 *   5. at least one distributor account with a member exists (otherwise nobody can sign in usefully).
 *
 * With --preview (M9): `npm run check:supabase:preview -- --expect-ref <new project ref>` first passes
 * `previewTargetProblem` — PRODUCTION_SUPABASE_REF set, the target named explicitly, every setting on that project, and
 * not Production — and STOPS before connecting if any of that fails. It then also checks the migrations document jobs
 * need (reading reservations D-085, jobs D-117, runner ticks D-118) and reports whether the LIVE_DRAFTS tables exist.
 */
import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";
import { DOCUMENTS_BUCKET, persistenceMode, supabaseConfig } from "../src/server/container";
import { previewTargetProblem, supabaseProjectRef } from "../src/server/supabase-project";

const TABLES = ["organizations", "memberships", "batches", "batch_edits", "extractions", "approvals", "draft_orders", "draft_order_lines", "transcriptions", "proposals", "clarifications", "audit_events"];
let failures = 0;
const ok = (m: string) => console.log(`  ✓ ${m}`);
const bad = (m: string) => {
  failures++;
  console.log(`  ✗ ${m}`);
};
const reason = (e: unknown) => (e as { code?: string }).code ?? (e instanceof Error ? e.message.split("\n")[0].slice(0, 160) : "unknown error");

const argValue = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const PREVIEW = process.argv.includes("--preview");
const JOB_TABLES = ["reading_reservations", "reading_provider_calls", "reading_blocks", "document_jobs", "document_job_steps", "job_runner_ticks"];
const LIVE_DRAFT_TABLES = ["retailers", "retailer_aliases", "products", "product_aliases"];

async function main() {
  if (PREVIEW) {
    const problem = previewTargetProblem(process.env, argValue("--expect-ref"));
    if (problem) {
      console.log(`  ✗ Refused before connecting to anything: ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`0. Preview target: project ${argValue("--expect-ref")!.trim().toLowerCase()} — named explicitly, every setting on it, not Production`);
  }
  console.log("1. Settings");
  let config;
  try {
    if (persistenceMode() !== "supabase") bad("PERSISTENCE is not \"supabase\" — the app would keep using the local store (DATA_DIR).");
    config = supabaseConfig();
    ok(`all Supabase settings present; project ${new URL(config.url).host}`);
    // D-070: which project this is, and whether it is the Production one (refs are not secret).
    const ref = supabaseProjectRef(config.url);
    const production = process.env.PRODUCTION_SUPABASE_REF?.trim().toLowerCase();
    if (supabaseProjectRef(config.databaseUrl) !== ref) bad("DATABASE_URL and SUPABASE_URL belong to different Supabase projects.");
    if (production && ref === production) bad(`this is the Production project (${production}); a Preview database must be a different project.`);
    else if (production) ok(`not the Production project (${production})`);
    if (process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() !== config.url) bad("NEXT_PUBLIC_SUPABASE_URL must equal SUPABASE_URL (the sign-in page uses it).");
    for (const k of Object.keys(process.env)) if (k.startsWith("NEXT_PUBLIC_") && /SECRET|SERVICE|DATABASE|PASSWORD/i.test(k)) bad(`${k}: a NEXT_PUBLIC_ variable is sent to every browser — never put a secret in one.`);
  } catch (e) {
    bad((e as Error).message);
    console.log(`\n${failures} problem(s). Fix the settings in .env.local and run again.`);
    process.exitCode = 1;
    return;
  }

  console.log("2. Database (DATABASE_URL)");
  const sql = postgres(config.databaseUrl, { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} });
  try {
    await sql`select 1`;
    ok("connected");
    const rows = await sql`select tablename, rowsecurity from pg_tables where schemaname = 'public' and tablename = any(${TABLES})`;
    const found = new Map(rows.map((r) => [String(r.tablename), Boolean(r.rowsecurity)]));
    const missing = TABLES.filter((t) => !found.has(t));
    if (missing.length) bad(`missing tables: ${missing.join(", ")} — run supabase/migrations/20261022120000_initial_schema.sql`);
    else ok(`all ${TABLES.length} tables present`);
    const noRls = TABLES.filter((t) => found.has(t) && !found.get(t));
    if (noRls.length) bad(`Row Level Security is OFF on: ${noRls.join(", ")}`);
    else if (!missing.length) ok("Row Level Security enabled on every table");
    // Second migration (agent tasks, exact-number checks; D-043): this code writes proposals.value_check.
    const [agent] = await sql`
      select to_regclass('public.agent_tasks') is not null as tasks,
             exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'proposals' and column_name = 'value_check') as value_check,
             coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.agent_tasks')), false) as rls`;
    if (!agent.tasks || !agent.value_check) bad("agent tasks / proposals.value_check missing — run supabase/migrations/20261023090000_agent_tasks_value_check.sql (proposals cannot be saved without it)");
    else if (!agent.rls) bad("Row Level Security is OFF on agent_tasks");
    else ok("agent tasks and exact-number check present (RLS on)");
    const [{ n: policies }] = await sql`select count(*)::int as n from pg_policies where schemaname = 'public'`;
    if (policies < 12) bad(`only ${policies} table policies (expected 12)`);
    else ok(`${policies} table policies`);
    const [{ n: storagePolicies }] = await sql`select count(*)::int as n from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'members read their organisation''s documents'`;
    if (storagePolicies !== 1) bad("the Storage read policy for `documents` is missing");
    else ok("Storage read policy present");
    const [{ n: trigger }] = await sql`select count(*)::int as n from pg_trigger where tgname = 'audit_events_append_only'`;
    if (trigger !== 1) bad("audit trail append-only trigger is missing");
    else ok("audit trail is append-only");
    if (PREVIEW) {
      // M9: document jobs need the reservation, job and tick tables, each with Row Level Security on.
      const jobRows = await sql`select tablename, rowsecurity from pg_tables where schemaname = 'public' and tablename = any(${JOB_TABLES})`;
      const have = new Map(jobRows.map((r) => [String(r.tablename), Boolean(r.rowsecurity)]));
      const absent = JOB_TABLES.filter((t) => !have.has(t));
      if (absent.length) bad(`document-job tables missing: ${absent.join(", ")} — run the reading-reservations, document-jobs and job-runner-ticks migrations, in that order`);
      else ok(`document-job tables present (${JOB_TABLES.length})`);
      const off = JOB_TABLES.filter((t) => have.has(t) && !have.get(t));
      if (off.length) bad(`Row Level Security is OFF on: ${off.join(", ")}`);
      const [{ n: drafts }] = await sql`select count(*)::int as n from pg_tables where schemaname = 'public' and tablename = any(${LIVE_DRAFT_TABLES})`;
      console.log(`  · LIVE_DRAFTS tables: ${drafts === 0 ? "not created (as planned: LIVE_DRAFTS stays off)" : `${drafts} of ${LIVE_DRAFT_TABLES.length} present (not needed; LIVE_DRAFTS stays off)`}`);
      const [{ real, synthetic }] = await sql`select count(*) filter (where name not like 'SYNTHETIC TEST%')::int as real, count(*) filter (where name like 'SYNTHETIC TEST%')::int as synthetic from organizations`;
      if (real > 0) bad(`${real} non-synthetic organisation(s) in this project: not an empty Preview project`);
      else ok(`organisations: ${synthetic} synthetic, 0 other`);
    }
    if (!missing.includes("memberships")) {
      const [{ orgs, members }] = await sql`select (select count(*)::int from organizations) as orgs, (select count(*)::int from memberships) as members`;
      if (members === 0) bad(`${orgs} distributor account(s), 0 members — add a user and a memberships row (see the setup checklist).`);
      else ok(`${orgs} distributor account(s), ${members} member(s)`);
    }
  } catch (e) {
    bad(`cannot use the database: ${reason(e)} (check the connection string, password and that you used the Session pooler URI)`);
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }

  console.log("3. Storage (SUPABASE_SECRET_KEY)");
  try {
    const admin = createClient(config.url, config.secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await admin.storage.getBucket(DOCUMENTS_BUCKET);
    if (error || !data) bad(`bucket "${DOCUMENTS_BUCKET}" not reachable: ${error?.message ?? "not found"} (wrong secret key, or the bucket was not created)`);
    else if (data.public) bad(`bucket "${DOCUMENTS_BUCKET}" is PUBLIC — turn "Public bucket" off`);
    else ok(`bucket "${DOCUMENTS_BUCKET}" exists and is private (limit ${data.file_size_limit ? `${Math.round(Number(data.file_size_limit) / 1048576)} MB` : "none"})`);
  } catch (e) {
    bad(`Storage check failed: ${reason(e)}`);
  }

  console.log("4. Auth and the publishable key");
  try {
    const res = await fetch(`${config.url}/auth/v1/settings`, { headers: { apikey: config.publishableKey } });
    if (!res.ok) bad(`Supabase Auth refused the publishable key (HTTP ${res.status})`);
    else {
      const settings = (await res.json()) as { disable_signup?: boolean; external?: { email?: boolean } };
      ok("Supabase Auth reachable with the publishable key");
      if (settings.external?.email === false) bad("the Email provider is disabled — the sign-in page uses email + password");
      if (settings.disable_signup === false) console.log("  ! sign-ups are open: anyone can create an account (they get no data without a membership). Consider turning \"Allow new users to sign up\" off.");
    }
    const anon = createClient(config.url, config.publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await anon.from("batches").select("id").limit(1);
    if (!error && (data?.length ?? 0) > 0) bad("the publishable key alone can read documents — RLS/grants are not as in the migration");
    else ok("the publishable key alone cannot read application data");
  } catch (e) {
    bad(`Auth check failed: ${reason(e)}`);
  }

  console.log(failures ? `\n${failures} problem(s) found.` : "\nAll checks passed. Next: npm run build && npm start, then sign in at http://localhost:3000/login.");
  process.exitCode = failures ? 1 : 0;
}

main();
