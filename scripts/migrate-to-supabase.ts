/**
 * Copies the local store (DATA_DIR) into Supabase. DESIGN.md §E.18.
 *
 *   npm run migrate:supabase -- --map-org dev-org=<org uuid> --map-user dev-user=<auth user uuid>            (plan only)
 *   npm run migrate:supabase -- --map-org dev-org=<uuid> --map-user dev-user=<uuid> --apply                  (copy, then verify)
 *   npm run migrate:supabase -- --map-org dev-org=<uuid> --map-user dev-user=<uuid> --verify                 (compare only)
 *
 * Reads DATA_DIR (default .data) and, for --apply/--verify, DATABASE_URL, SUPABASE_URL and
 * SUPABASE_SECRET_KEY from the environment (.env.local is loaded by the npm script). Never prints
 * secret values. The local files are only read; re-running is safe.
 */
import { createClient } from "@supabase/supabase-js";
import { PostgresRepository } from "../src/server/adapters/postgres";
import { SupabaseDocumentStorage, type StorageBucket } from "../src/server/adapters/supabase-storage";
import { DOCUMENTS_BUCKET, resolveDataDir } from "../src/server/container";
import { applyMigration, loadLocalSource, planMigration, verifyMigration, type IdMaps, type MigrationReport } from "../src/server/migrate";

function args() {
  const a = process.argv.slice(2);
  const maps: IdMaps = { orgs: {}, users: {} };
  let mode: "plan" | "apply" | "verify" = "plan";
  let dataDir = process.env.DATA_DIR;
  for (let i = 0; i < a.length; i++) {
    const next = () => {
      const v = a[++i];
      if (!v) throw new Error(`${a[i - 1]} needs a value`);
      return v;
    };
    if (a[i] === "--apply") mode = "apply";
    else if (a[i] === "--verify") mode = "verify";
    else if (a[i] === "--data-dir") dataDir = next();
    else if (a[i] === "--map-org" || a[i] === "--map-user") {
      const flag = a[i];
      const [from, to] = next().split("=");
      if (!from || !to) throw new Error(`${flag} expects old=new`);
      (flag === "--map-org" ? maps.orgs : maps.users)[from] = to;
    } else throw new Error(`Unknown argument ${a[i]}`);
  }
  return { mode, maps, dataDir: resolveDataDir(dataDir, process.cwd()) };
}

function target() {
  const missing = ["DATABASE_URL", "SUPABASE_URL", "SUPABASE_SECRET_KEY"].filter((n) => !process.env[n]?.trim());
  if (missing.length) throw new Error(`Set ${missing.join(", ")} (server-side, e.g. in .env.local) to write to Supabase.`);
  const repo = PostgresRepository.connect(process.env.DATABASE_URL!, { max: 2 });
  const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  return { repo, storage: new SupabaseDocumentStorage(admin.storage.from(DOCUMENTS_BUCKET) as unknown as StorageBucket) };
}

function print(title: string, r: MigrationReport) {
  console.log(`\n${title}`);
  console.log(`  documents: ${r.documents.total} total · ${r.documents.copied} copied · ${r.documents.alreadyPresent} already in Supabase · ${r.documents.failed} failed`);
  console.log(`  files: ${r.files.uploaded} uploaded · ${r.files.alreadyPresent} already stored`);
  console.log(`  proposals ${r.proposals} · clarifications ${r.clarifications} · transcriptions ${r.transcriptions}`);
  for (const p of r.problems) console.log(`  ! ${p}`);
}

async function main() {
  const { mode, maps, dataDir } = args();
  const source = await loadLocalSource(dataDir);
  console.log(`Local store: ${dataDir} (read only)`);
  const plan = await planMigration(source, maps);
  print("Plan (nothing written)", plan);
  if (mode === "plan") {
    console.log(plan.problems.length ? "\nFix the problems above, then run with --apply." : "\nReady. Run again with --apply to copy.");
    process.exitCode = plan.problems.length ? 1 : 0;
    return;
  }
  const t = target();
  try {
    if (mode === "apply") print("Applied", await applyMigration(source, maps, t));
    const diffs = await verifyMigration(source, maps, t);
    console.log(diffs.length ? `\nVerification found ${diffs.length} difference(s):\n  ${diffs.join("\n  ")}` : "\nVerification: Supabase matches the local store.");
    process.exitCode = diffs.length ? 1 : 0;
  } finally {
    await t.repo.close();
  }
}

main().catch((e) => {
  console.error(`Migration stopped: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
