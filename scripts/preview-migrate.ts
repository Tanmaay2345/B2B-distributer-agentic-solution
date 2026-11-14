/**
 * WRITES the schema to the separate Preview Supabase project only (D-141, M9):
 *
 *   npm run migrations:apply:preview -- --allow-write --expect-ref <new project ref>
 *
 * Before connecting it passes the same gate as the other Preview scripts (`previewTargetProblem`): PRODUCTION_SUPABASE_REF
 * set, the target named explicitly, DATABASE_URL / SUPABASE_URL / NEXT_PUBLIC_SUPABASE_URL all on that project, and not
 * Production. It then refuses any project holding a non-synthetic organisation, and applies the missing migrations in
 * order (`applyMigrations`): each pre-check first, each migration in one transaction. LIVE_DRAFTS is not applied.
 * There is deliberately no Production variant: Production migrations stay a manual, approved step.
 */
import path from "node:path";
import postgres from "postgres";
import { applyMigrations, migrationStatus, MigrationRefused } from "../src/server/migrations";
import { previewTargetProblem } from "../src/server/supabase-project";

async function main(): Promise<number> {
  const i = process.argv.indexOf("--expect-ref");
  const problem = previewTargetProblem(process.env, i >= 0 ? process.argv[i + 1] : undefined);
  if (problem) {
    console.error(`Refused before connecting to anything: ${problem}`);
    return 4;
  }
  if (!process.argv.includes("--allow-write")) {
    console.error("Writes the schema to the Preview project. Re-run with --allow-write.");
    return 2;
  }
  const sql = postgres(process.env.DATABASE_URL!.trim(), { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} });
  try {
    const status = await migrationStatus(sql);
    if (status[0].applied) {
      const [{ n }] = await sql`select count(*)::int as n from organizations where name not like 'SYNTHETIC TEST%'`;
      if (n > 0) {
        console.error(`Refused: the project has ${n} non-synthetic organisation(s). This script only prepares an empty Preview project.`);
        return 3;
      }
    }
    console.log(`Preview project ${process.argv[i + 1].trim().toLowerCase()}:`);
    const r = await applyMigrations(sql, { root: path.resolve(import.meta.dirname, ".."), log: (l) => console.log(l) });
    console.log(`Done: ${r.applied.length} applied, ${r.skipped.length} already there. Next: part 1 of supabase/checks/preview-m9-verify.sql.`);
    return 0;
  } catch (e) {
    if (e instanceof MigrationRefused) {
      console.error(`Refused: ${e.message}`);
      return 3;
    }
    throw e;
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("preview migrate failed:", (e as { code?: string }).code ?? (e as Error).message.split("\n")[0].slice(0, 160));
    process.exit(1);
  },
);
