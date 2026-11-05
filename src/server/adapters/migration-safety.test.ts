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
 * A rehearsal of the D-084/D-086 migration on a database built the way Production was: the shim, the two earlier
 * migrations and real rows, without the new migration. Every existing table is fingerprinted before and after applying
 * and after rolling back. The same SQL files are run that would be run for real, each in one transaction.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();
const ROOT = path.resolve(import.meta.dirname, "../../..");
const NEW = "20261105120000_reading_reservations.sql";
const NEW_TABLES = ["demo_passes", "reading_blocks", "reading_provider_calls", "reading_reservations", "voice_provider_calls", "voice_reservations"];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

describe.skipIf(!hasPostgres)("the reservations migration on existing data", () => {
  const name = `m_${randomUUID().replace(/-/g, "")}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let url: string;
  let dir: string;
  let forward: string;
  let back: string;
  let orgId: string;

  /** Exact content of every table that existed before, including auth and storage. */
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
    url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
    sql = postgres(url, { max: 1, onnotice: () => {} });
    dir = await mkdtemp(path.join(tmpdir(), "migration-"));
    await sql.unsafe(await readFile(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
    const files = (await readdir(path.join(ROOT, "supabase/migrations"))).filter((f) => f.endsWith(".sql") && f !== NEW).sort();
    for (const f of files) await sql.unsafe(await readFile(path.join(ROOT, "supabase/migrations", f), "utf8"));
    forward = await readFile(path.join(ROOT, "supabase/migrations", NEW), "utf8");
    back = await readFile(path.join(ROOT, "supabase/manual/rollback-20261105120000.sql"), "utf8");

    // Real rows, written by the real service: a retailer's document, its audit trail and an approved draft order.
    [{ id: orgId }] = (await sql`insert into organizations (name) values ('Existing Distributor') returning id`) as unknown as { id: string }[];
    const userId = randomUUID();
    await sql`insert into auth.users (id, email) values (${userId}, 'existing@example.test')`;
    await sql`insert into memberships (org_id, user_id) values (${orgId}, ${userId})`;
    const repo = PostgresRepository.connect(url);
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: new FixtureExtractor() });
    const s = service.forActor({ orgId, userId });
    const b = await s.upload({ bytes: PNG, originalName: "existing.png" });
    await (await s.startReading(b.id)).finish();
    const v = await s.view(b.id);
    await s.confirm(b.id, v.batch.revision).catch(() => {}); // the fixture may need review; rows exist either way
    await repo.close();
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("applies, leaves every existing row untouched, rolls back, and can be applied again", async () => {
    const before = await fingerprint();
    expect(Number(before["public.\"batches\""].split(":")[0])).toBeGreaterThan(0);
    expect(Number(before["public.\"audit_events\""].split(":")[0])).toBeGreaterThan(0);

    await apply(forward);
    expect(await newTables()).toEqual(NEW_TABLES);
    expect(await fingerprint()).toEqual(before);

    const rls = await sql`select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relname = any(${NEW_TABLES})`;
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
    for (const t of NEW_TABLES) {
      for (const role of ["anon", "authenticated"]) {
        const [{ allowed }] = await sql`select has_table_privilege(${role}, ${`public.${t}`}, 'select, insert, update, delete') as allowed`;
        expect(allowed).toBe(false);
      }
    }

    await expect(apply(forward)).rejects.toBeTruthy(); // a second run fails as a whole
    expect(await newTables()).toEqual(NEW_TABLES);

    await apply(back);
    expect(await newTables()).toEqual([]);
    expect(await fingerprint()).toEqual(before);

    await apply(forward);
    expect(await newTables()).toEqual(NEW_TABLES);
    expect(await fingerprint()).toEqual(before);
  });

  it("a failure part-way applies nothing", async () => {
    await apply(back);
    await expect(apply(`${forward}\nselect 1 / 0;`)).rejects.toBeTruthy();
    expect(await newTables()).toEqual([]);
    await apply(forward);
  });

  it("existing rows work with the new code straight away", async () => {
    const repo = PostgresRepository.connect(url);
    const decision = await repo.readingUsage(new Date(0).toISOString());
    expect(decision).toEqual([]);
    await repo.close();
  });
});
