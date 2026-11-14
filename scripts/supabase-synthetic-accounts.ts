/**
 * Creates (or re-uses) the two SYNTHETIC test accounts in the Supabase project from .env.local, for the
 * live workflow test (scripts/supabase-workflow.ts). Writes to the project:
 *
 *   npm run supabase:synthetic-accounts -- --allow-write
 *
 * Safety boundary (DESIGN.md §J.0.21): refuses unless every organisation in the project is a synthetic test
 * organisation (name starting "SYNTHETIC TEST"), so it never adds test users next to real business data.
 * Each account = one Supabase Auth user (admin API, email confirmed, no email sent) + one organisation +
 * one membership. The generated passwords are written only to .env.supabase-test.local (git-ignored,
 * mode 600) and are never printed.
 *
 * With --preview (M9): `npm run supabase:synthetic-accounts:preview -- --allow-write --expect-ref <new project ref>`
 * first passes `previewTargetProblem` (PRODUCTION_SUPABASE_REF set, the target named explicitly, every setting on that
 * project, not Production) and refuses to write the Production sign-in file; only then does it connect.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";
import { supabaseConfig } from "../src/server/container";
import { previewTargetProblem } from "../src/server/supabase-project";

export const SYNTHETIC_PREFIX = "SYNTHETIC TEST";
const ACCOUNTS = [
  { key: "A", org: `${SYNTHETIC_PREFIX} — Distributor A`, email: "kirana-synthetic-a@example.com" },
  { key: "B", org: `${SYNTHETIC_PREFIX} — Distributor B`, email: "kirana-synthetic-b@example.com" },
] as const;
// SUPABASE_TEST_ENV_FILE lets the Preview project keep its own file (D-070), so Production test sign-ins are never overwritten.
const ENV_FILE = process.env.SUPABASE_TEST_ENV_FILE?.trim() || ".env.supabase-test.local";

function readEnvFile(): Record<string, string> {
  if (!existsSync(ENV_FILE)) return {};
  return Object.fromEntries(
    readFileSync(ENV_FILE, "utf8")
      .split("\n")
      .filter((l) => /^[A-Z0-9_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

async function main(): Promise<number> {
  if (!process.argv.includes("--allow-write")) {
    console.error("Writes synthetic users/organisations to the Supabase project. Re-run with --allow-write.");
    return 2;
  }
  if (process.argv.includes("--preview")) {
    const i = process.argv.indexOf("--expect-ref");
    const problem = previewTargetProblem(process.env, i >= 0 ? process.argv[i + 1] : undefined);
    if (problem) {
      console.error(`Refused before connecting to anything: ${problem}`);
      return 4;
    }
    if (ENV_FILE === ".env.supabase-test.local") {
      console.error("Refused: --preview must write its own sign-in file (SUPABASE_TEST_ENV_FILE), never the Production one.");
      return 4;
    }
  }
  const config = supabaseConfig();
  const sql = postgres(config.databaseUrl, { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} });
  const admin = createClient(config.url, config.secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const real = await sql`select count(*)::int as n from organizations where name not like ${SYNTHETIC_PREFIX + "%"}`;
    if (real[0].n > 0) {
      console.error(`Refused: the project has ${real[0].n} non-synthetic organisation(s). Test accounts are only added to a project without real business data.`);
      return 3;
    }
    const env = readEnvFile();
    for (const a of ACCOUNTS) {
      const pwKey = `SUPABASE_TEST_USER_${a.key}_PASSWORD`;
      let password = env[pwKey];
      const [existing] = await sql`select id from auth.users where email = ${a.email}`;
      let userId = existing ? String(existing.id) : null;
      if (!password || !userId) {
        password = randomBytes(24).toString("base64url");
        if (userId) {
          const { error } = await admin.auth.admin.updateUserById(userId, { password });
          if (error) throw new Error(`could not reset the synthetic user ${a.key}: ${error.message}`);
        } else {
          const { data, error } = await admin.auth.admin.createUser({ email: a.email, password, email_confirm: true, user_metadata: { synthetic_test: true } });
          if (error || !data.user) throw new Error(`could not create the synthetic user ${a.key}: ${error?.message}`);
          userId = data.user.id;
        }
      }
      let [org] = await sql`select id from organizations where name = ${a.org}`;
      if (!org) [org] = await sql`insert into organizations (name) values (${a.org}) returning id`;
      await sql`insert into memberships (org_id, user_id, role) values (${org.id}, ${userId}, 'owner') on conflict do nothing`;
      env[`SUPABASE_TEST_USER_${a.key}_EMAIL`] = a.email;
      env[pwKey] = password;
      console.log(`  ✓ account ${a.key}: "${a.org}", user ${a.email} (id ${userId}), membership owner`);
    }
    env.SUPABASE_TEST_PROJECT_REF = new URL(config.url).host.split(".")[0];
    writeFileSync(ENV_FILE, `# Synthetic test accounts for scripts/supabase-workflow.ts. Git-ignored. Do not share.\n${Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n")}\n`, { mode: 0o600 });
    chmodSync(ENV_FILE, 0o600);
    console.log(`  ✓ sign-in details written to ${ENV_FILE} (passwords not shown)`);
    return 0;
  } finally {
    await sql.end();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("supabase:synthetic-accounts failed:", (e as Error).message.split("\n")[0].slice(0, 200));
    process.exit(1);
  },
);
