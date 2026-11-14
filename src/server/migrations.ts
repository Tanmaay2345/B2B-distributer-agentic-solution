import { readFile } from "node:fs/promises";
import path from "node:path";
import type postgres from "postgres";

/**
 * D-141: the schema migrations in order, how to tell whether each is applied, and a guarded way to apply them.
 * Used by the read-only status script (`scripts/migration-status.ts`) and the Preview migration script
 * (`scripts/preview-migrate.ts`). Production migrations stay a manual, approved step; this module never chooses a target.
 */
export interface Migration {
  file: string;
  /** A table the migration creates: present ⇔ applied. */
  marker: string;
  /** Its read-only pre-check in supabase/checks (null: the first migration, on an empty project). */
  check: string | null;
  /** Pre-check rows that inform but do not gate THIS migration (e.g. pg_cron availability matters for the schedule). */
  advisoryRows?: number[];
  /** Applied only when asked for by name (LIVE_DRAFTS stays off). */
  optional?: boolean;
}

export const MIGRATIONS: readonly Migration[] = [
  { file: "20261022120000_initial_schema.sql", marker: "public.organizations", check: null },
  { file: "20261023090000_agent_tasks_value_check.sql", marker: "public.agent_tasks", check: "before-20261023090000.sql" },
  { file: "20261105120000_reading_reservations.sql", marker: "public.reading_reservations", check: "before-20261105120000.sql" },
  { file: "20261113120000_document_jobs.sql", marker: "public.document_jobs", check: "before-20261113120000.sql" },
  { file: "20261114090000_job_runner_ticks.sql", marker: "public.job_runner_ticks", check: "before-20261114090000.sql", advisoryRows: [4, 5] },
  { file: "20261114120000_live_drafts.sql", marker: "public.retailers", check: "before-20261114120000.sql", optional: true },
];

export type Sql = postgres.Sql;

/** Which migrations a database has (read-only: the catalog only). */
export async function migrationStatus(sql: Sql): Promise<{ file: string; applied: boolean; optional: boolean }[]> {
  const out: { file: string; applied: boolean; optional: boolean }[] = [];
  for (const m of MIGRATIONS) {
    const [row] = await sql`select to_regclass(${m.marker}) is not null as applied`;
    out.push({ file: m.file, applied: Boolean(row.applied), optional: m.optional === true });
  }
  return out;
}

export class MigrationRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationRefused";
  }
}

/** The first statement of a SQL file, comment lines removed (the pre-checks' gating query). */
export function firstStatement(text: string): string {
  const body = text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  const first = body.split(/;\s*(?:\n|$)/).map((s) => s.trim()).find(Boolean);
  if (!first) throw new Error("empty SQL file");
  return first;
}

/**
 * Applies the missing migrations in order: each one's pre-check first (any gating row not `ok` → refused, nothing of
 * that migration applied), then the migration in ONE transaction (a failure part-way applies nothing), then its marker
 * is checked. Already-applied migrations are skipped; a database with a later migration but not an earlier one is
 * refused (it is not in a state these files were written for). Optional migrations only when named in `include`.
 */
export async function applyMigrations(sql: Sql, opts: { root: string; include?: string[]; log?: (line: string) => void }): Promise<{ applied: string[]; skipped: string[] }> {
  const log = opts.log ?? (() => {});
  const status = await migrationStatus(sql);
  const wanted = MIGRATIONS.filter((m) => !m.optional || opts.include?.includes(m.file));
  const lastApplied = Math.max(-1, ...status.map((s, i) => (s.applied ? i : -1)));
  const gap = status.findIndex((s, i) => !s.applied && i < lastApplied && !MIGRATIONS[i].optional);
  if (gap >= 0) throw new MigrationRefused(`out of order: ${status[lastApplied].file} is applied but ${status[gap].file} is not. Nothing was applied.`);
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const m of wanted) {
    if (status.find((s) => s.file === m.file)!.applied) {
      skipped.push(m.file);
      log(`  · ${m.file}: already applied`);
      continue;
    }
    if (m.check) {
      const rows = await sql.unsafe(firstStatement(await readFile(path.join(opts.root, "supabase/checks", m.check), "utf8")));
      const stops = rows.filter((r) => r.result !== "ok" && r.result !== "info" && !(m.advisoryRows ?? []).includes(Number(r.n)));
      if (stops.length) throw new MigrationRefused(`${m.file}: its pre-check stopped (${stops.map((r) => `row ${r.n}: ${r.check} — expected ${r.expected}, found ${r.actual}`).join("; ")}). Nothing of it was applied.`);
      const advisory = rows.filter((r) => r.result !== "ok" && (m.advisoryRows ?? []).includes(Number(r.n)));
      for (const r of advisory) log(`  ! ${m.file}: pre-check row ${r.n} (${r.check}) is not ok — not needed for this migration (needed before the scheduler)`);
    }
    const text = await readFile(path.join(opts.root, "supabase/migrations", m.file), "utf8");
    await sql.begin((tx) => tx.unsafe(text));
    const [row] = await sql`select to_regclass(${m.marker}) is not null as applied`;
    if (!row.applied) throw new MigrationRefused(`${m.file} ran but ${m.marker} is not there.`);
    applied.push(m.file);
    log(`  ✓ ${m.file}: applied`);
  }
  return { applied, skipped };
}
