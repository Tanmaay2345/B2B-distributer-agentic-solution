import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgAdminUrl } from "./pg-test-db";

/**
 * A rehearsal of the D-118 migration on a database built the way it will be just before: the shim and every earlier
 * migration (D-117 included), with rows in them. Every existing table is fingerprinted before and after applying and
 * after rolling back; the same SQL files run that would run for real, each in one transaction.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();
const ROOT = path.resolve(import.meta.dirname, "../../..");
const NEW = "20261114090000_job_runner_ticks.sql";

describe.skipIf(!hasPostgres)("the scheduler run-history migration on existing data (D-118)", () => {
  const name = `k_${randomUUID().replace(/-/g, "")}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let forward: string;
  let back: string;
  let check: string;
  const fingerprint = async () => {
    const tables = await sql`select schemaname, tablename from pg_tables where schemaname in ('public', 'auth', 'storage') and tablename <> 'job_runner_ticks' order by 1, 2`;
    const out: Record<string, string> = {};
    for (const t of tables) {
      const q = `${t.schemaname}."${t.tablename}"`;
      const [row] = await sql.unsafe(`select count(*)::text || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as f from ${q} x`);
      out[q] = String(row.f);
    }
    return out;
  };
  const apply = (text: string) => sql.begin((tx) => tx.unsafe(text));
  const exists = async () => (await sql`select count(*)::int as n from pg_tables where schemaname = 'public' and tablename = 'job_runner_ticks'`)[0].n === 1;

  beforeAll(async () => {
    const adminUrl = pgAdminUrl();
    admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    sql = postgres(adminUrl.replace(/\/[^/]*$/, `/${name}`), { max: 1, onnotice: () => {} });
    dir = await mkdtemp(path.join(tmpdir(), "ticks-migration-"));
    await sql.unsafe(await readFile(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
    for (const f of (await readdir(path.join(ROOT, "supabase/migrations"))).filter((f) => f.endsWith(".sql") && f !== NEW).sort()) {
      await sql.unsafe(await readFile(path.join(ROOT, "supabase/migrations", f), "utf8"));
    }
    forward = await readFile(path.join(ROOT, "supabase/migrations", NEW), "utf8");
    back = await readFile(path.join(ROOT, "supabase/manual/rollback-20261114090000.sql"), "utf8");
    check = await readFile(path.join(ROOT, "supabase/checks/before-20261114090000.sql"), "utf8");
    await sql`insert into organizations (name) values ('Existing Distributor')`;
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("the read-only pre-check passes for the migration and changes nothing (pg_cron / pg_net are only reported here)", async () => {
    const before = await fingerprint();
    const [rows] = (await sql.unsafe(check).simple()) as unknown as { n: number; result: string }[][];
    expect(rows.filter((r) => Number(r.n) <= 3).map((r) => r.result)).toEqual(["ok", "ok", "ok"]);
    expect(await fingerprint()).toEqual(before);
  });

  it("applies without touching existing rows, rolls back, applies again; a second run fails as a whole", async () => {
    const before = await fingerprint();
    await apply(forward);
    expect(await exists()).toBe(true);
    expect(await fingerprint()).toEqual(before);
    const [rls] = await sql`select relrowsecurity from pg_class where relname = 'job_runner_ticks'`;
    expect(rls.relrowsecurity).toBe(true);
    const [priv] = await sql`select has_table_privilege('authenticated', 'public.job_runner_ticks', 'select') as s, has_table_privilege('anon', 'public.job_runner_ticks', 'insert') as i`;
    expect(priv).toEqual({ s: false, i: false });
    await expect(apply(forward)).rejects.toBeTruthy();
    await apply(back);
    expect(await exists()).toBe(false);
    expect(await fingerprint()).toEqual(before);
    await apply(forward);
    expect(await exists()).toBe(true);
    await apply(back);
  });

  it("a failure part-way applies nothing", async () => {
    await expect(apply(`${forward}\nselect 1 / 0;`)).rejects.toBeTruthy();
    expect(await exists()).toBe(false);
  });
});
