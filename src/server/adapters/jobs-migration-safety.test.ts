import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService } from "../service";
import { LocalDocumentStorage } from "./local";
import { pgAdminUrl } from "./pg-test-db";
import { PostgresRepository } from "./postgres";

/**
 * A rehearsal of the D-117 migration on a database built the way Production is now: the shim, every earlier migration and
 * real rows written by the real service, without the new migration. Every existing table is fingerprinted before and
 * after applying and after rolling back. The same SQL files are run that would be run for real, each in one transaction.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();
const ROOT = path.resolve(import.meta.dirname, "../../..");
const NEW = "20261113120000_document_jobs.sql";
const NEW_TABLES = ["document_job_steps", "document_jobs"];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);

describe.skipIf(!hasPostgres)("the document jobs migration on existing data (D-117)", () => {
  const name = `j_${randomUUID().replace(/-/g, "")}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let forward: string;
  let back: string;
  let check: string;

  const fingerprint = async () => {
    const tables = await sql`select schemaname, tablename from pg_tables where schemaname in ('public', 'auth', 'storage') and not (schemaname = 'public' and tablename = any(${NEW_TABLES})) order by 1, 2`;
    const out: Record<string, string> = {};
    for (const t of tables) {
      const q = `${t.schemaname}."${t.tablename}"`;
      const [row] = await sql.unsafe(`select count(*)::text || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as f from ${q} x`);
      out[q] = String(row.f);
    }
    return out;
  };
  const apply = (text: string) => sql.begin((tx) => tx.unsafe(text));
  const newTables = async () => (await sql`select tablename from pg_tables where schemaname = 'public' and tablename = any(${NEW_TABLES}) order by 1`).map((r) => r.tablename);

  beforeAll(async () => {
    const adminUrl = pgAdminUrl();
    admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    const url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
    sql = postgres(url, { max: 1, onnotice: () => {} });
    dir = await mkdtemp(path.join(tmpdir(), "jobs-migration-"));
    await sql.unsafe(await readFile(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
    const files = (await readdir(path.join(ROOT, "supabase/migrations"))).filter((f) => f.endsWith(".sql") && f !== NEW).sort();
    for (const f of files) await sql.unsafe(await readFile(path.join(ROOT, "supabase/migrations", f), "utf8"));
    forward = await readFile(path.join(ROOT, "supabase/migrations", NEW), "utf8");
    back = await readFile(path.join(ROOT, "supabase/manual/rollback-20261113120000.sql"), "utf8");
    check = await readFile(path.join(ROOT, "supabase/checks/before-20261113120000.sql"), "utf8");

    const [{ id: orgId }] = (await sql`insert into organizations (name) values ('Existing Distributor') returning id`) as unknown as { id: string }[];
    const userId = randomUUID();
    await sql`insert into auth.users (id, email) values (${userId}, 'existing@example.test')`;
    await sql`insert into memberships (org_id, user_id) values (${orgId}, ${userId})`;
    // Real rows by the real service, the way it runs today (jobs off): a document, its reading and audit trail.
    const repo = PostgresRepository.connect(url);
    const s = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: new FixtureExtractor() }).forActor({ orgId, userId });
    const b = await s.upload({ bytes: PNG, originalName: "existing.png" });
    await (await s.startReading(b.id)).finish();
    await repo.close();
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("the read-only pre-check passes and changes nothing", async () => {
    const before = await fingerprint();
    const rows = await sql.unsafe(check);
    expect(rows.map((r) => r.result)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(await fingerprint()).toEqual(before);
  });

  it("applies, leaves every existing row untouched, rolls back, and can be applied again", async () => {
    const before = await fingerprint();
    expect(Number(before['public."batches"'].split(":")[0])).toBeGreaterThan(0);
    await apply(forward);
    expect(await newTables()).toEqual(NEW_TABLES);
    expect(await fingerprint()).toEqual(before);
    await expect(apply(forward)).rejects.toBeTruthy(); // a second run fails as a whole
    await apply(back);
    expect(await newTables()).toEqual([]);
    expect(await fingerprint()).toEqual(before);
    await apply(forward);
    expect(await newTables()).toEqual(NEW_TABLES);
    expect(await fingerprint()).toEqual(before);
    await apply(back);
  });

  it("a failure part-way applies nothing", async () => {
    await expect(apply(`${forward}\nselect 1 / 0;`)).rejects.toBeTruthy();
    expect(await newTables()).toEqual([]);
  });
});
