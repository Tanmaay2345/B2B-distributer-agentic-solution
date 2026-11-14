import { randomUUID } from "node:crypto";
import { readFileSync as readSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, firstStatement, migrationStatus, MigrationRefused, MIGRATIONS } from "../migrations";
import { pgAdminUrl } from "./pg-test-db";

/**
 * D-141: the guarded migration runner and the read-only status, on a real local PostgreSQL built like a new Supabase
 * project (the shim only). Proves the order, the pre-check gate, skipping what is applied, the out-of-order refusal and
 * that LIVE_DRAFTS is applied only when named. No deployed database is involved.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();
const ROOT = path.resolve(import.meta.dirname, "../../..");
const open: { admin: postgres.Sql; sql: postgres.Sql; name: string }[] = [];

async function freshProject() {
  const admin = postgres(pgAdminUrl(), { max: 1, onnotice: () => {} });
  const name = `mig_${randomUUID().replace(/-/g, "")}`;
  await admin.unsafe(`create database ${name}`);
  const sql = postgres(pgAdminUrl().replace(/\/[^/]*$/, `/${name}`), { max: 1, onnotice: () => {} });
  await sql.unsafe(await readFile(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
  open.push({ admin, sql, name });
  return sql;
}
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.sql.end();
    await o.admin.unsafe(`drop database if exists ${o.name} with (force)`);
    await o.admin.end();
  }
});

describe("the pre-checks' gating query", () => {
  it("is the first statement of each file, comments removed", async () => {
    for (const m of MIGRATIONS.filter((x) => x.check)) {
      const q = firstStatement(await readFile(path.join(ROOT, "supabase/checks", m.check!), "utf8"));
      expect(q).toMatch(/^(select|with)\b/i);
      expect(q).not.toMatch(/;/);
    }
  });
});

describe.skipIf(!hasPostgres)("applying the migrations to a new project (D-141)", () => {
  it("a new project: the five in order, each after its pre-check; LIVE_DRAFTS left out; a second run applies nothing", async () => {
    const sql = await freshProject();
    expect((await migrationStatus(sql)).every((s) => !s.applied)).toBe(true);
    const log: string[] = [];
    const first = await applyMigrations(sql, { root: ROOT, log: (l) => log.push(l) });
    expect(first.applied).toEqual(MIGRATIONS.filter((m) => !m.optional).map((m) => m.file));
    expect((await migrationStatus(sql)).map((s) => [s.file.slice(15), s.applied])).toEqual([
      ["initial_schema.sql", true],
      ["agent_tasks_value_check.sql", true],
      ["reading_reservations.sql", true],
      ["document_jobs.sql", true],
      ["job_runner_ticks.sql", true],
      ["live_drafts.sql", false],
    ]);
    // Local PostgreSQL has no pg_cron / pg_net: said, but it does not stop the ticks table (only the schedule needs them).
    expect(log.some((l) => /job_runner_ticks.*row 4.*pg_cron/.test(l))).toBe(true);
    // The M9 verification's part 1 agrees: every check ok.
    const verify = firstStatement(await readFile(path.join(ROOT, "supabase/checks/preview-m9-verify.sql"), "utf8"));
    const rows = await sql.unsafe(verify);
    expect(rows.filter((r) => r.result !== "ok").map((r) => r.check)).toEqual([]);
    expect(await applyMigrations(sql, { root: ROOT })).toEqual({ applied: [], skipped: first.applied });
  });

  it("LIVE_DRAFTS only when named", async () => {
    const sql = await freshProject();
    const r = await applyMigrations(sql, { root: ROOT, include: ["20261114120000_live_drafts.sql"] });
    expect(r.applied).toHaveLength(6);
  });

  it("a pre-check that stops: refused, and nothing of that migration is applied", async () => {
    const fresh = await freshProject();
    // Apply the first three, then leave a stray table the document-jobs pre-check must refuse (row 2).
    for (const m of MIGRATIONS.slice(0, 3)) await fresh.begin((tx) => tx.unsafe(readFileSync(m.file)));
    await fresh`create table public.document_job_steps (id int)`;
    const error = await applyMigrations(fresh, { root: ROOT }).catch((e) => e);
    expect(error).toBeInstanceOf(MigrationRefused);
    expect(error.message).toMatch(/20261113120000_document_jobs\.sql: its pre-check stopped \(row 2: none of the new tables exists yet/);
    expect((await migrationStatus(fresh)).find((s) => s.file.includes("document_jobs"))!.applied).toBe(false);
  });

  it("a database with a later migration but not an earlier one is refused before anything is applied", async () => {
    const sql = await freshProject();
    for (const m of MIGRATIONS.slice(0, 2)) await sql.begin((tx) => tx.unsafe(readFileSync(m.file)));
    await sql`create table public.document_jobs (id int)`; // looks like D-117 without D-085
    const error = await applyMigrations(sql, { root: ROOT }).catch((e) => e);
    expect(error.message).toMatch(/^out of order: 20261113120000_document_jobs\.sql is applied but 20261105120000_reading_reservations\.sql is not/);
    expect((await migrationStatus(sql)).find((s) => s.file.includes("reading_reservations"))!.applied).toBe(false);
  });
});

function readFileSync(file: string): string {
  return readSync(path.join(ROOT, "supabase/migrations", file), "utf8");
}
