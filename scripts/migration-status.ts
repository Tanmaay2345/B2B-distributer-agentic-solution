/**
 * READ-ONLY (D-141): which schema migrations a database has. It reads the catalog only and prints the project ref
 * (not a secret), never the connection string.
 *
 *   npm run migrations:status:preview -- --expect-ref <new project ref>   # the separate Preview project (gated)
 *   node --env-file=<file> --conditions=react-server --import tsx scripts/migration-status.ts   # any DATABASE_URL
 *
 * Pointing it at Production's DATABASE_URL reads Production's catalog: do that only with the owner's approval.
 */
import postgres from "postgres";
import { migrationStatus } from "../src/server/migrations";
import { previewTargetProblem, supabaseProjectRef } from "../src/server/supabase-project";

async function main(): Promise<number> {
  if (process.argv.includes("--preview")) {
    const i = process.argv.indexOf("--expect-ref");
    const problem = previewTargetProblem(process.env, i >= 0 ? process.argv[i + 1] : undefined);
    if (problem) {
      console.error(`Refused before connecting to anything: ${problem}`);
      return 4;
    }
  }
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    console.error("DATABASE_URL is not set.");
    return 2;
  }
  console.log(`Project: ${supabaseProjectRef(url) ?? "(not a Supabase URL)"}`);
  const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} });
  try {
    for (const s of await migrationStatus(sql)) console.log(`  ${s.applied ? "✓ applied    " : "· not applied"}  ${s.file}${s.optional ? "  (optional: LIVE_DRAFTS)" : ""}`);
    return 0;
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("migration status failed:", (e as { code?: string }).code ?? (e as Error).message.split("\n")[0].slice(0, 160));
    process.exit(1);
  },
);
