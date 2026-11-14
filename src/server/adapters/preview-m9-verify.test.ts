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
 * M9 (A2): supabase/checks/preview-m9-verify.sql, the read-only verification for the separate Preview project, run on a
 * database built the way that project will be — the shim and every migration except LIVE_DRAFTS — so its column names and
 * expectations are proven, and it is proven to write nothing. Synthetic names only.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();
const ROOT = path.resolve(import.meta.dirname, "../../..");
const FILE = path.join(ROOT, "supabase/checks/preview-m9-verify.sql");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4]);

/** The file's statements, comments removed. */
async function statements(): Promise<string[]> {
  const text = (await readFile(FILE, "utf8")).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  return text.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
}

describe("the M9 Preview verification SQL is read-only", () => {
  it("three SELECT statements and no statement that could write", async () => {
    const parts = await statements();
    expect(parts).toHaveLength(3);
    for (const p of parts) {
      expect(p).toMatch(/^select\b/i);
      expect(p).not.toMatch(/\b(insert|update|delete|create|drop|alter|truncate|grant|revoke|copy|call|do)\b\s/i);
    }
  });
});

describe.skipIf(!hasPostgres)("the M9 Preview verification SQL on a Preview-shaped database", () => {
  const name = `m9_${randomUUID().replace(/-/g, "")}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let url: string;
  let dir: string;
  let parts: string[];
  const fingerprint = async () => {
    const [row] = await sql`select (select count(*) from organizations)::text || ':' || (select count(*) from batches)::text || ':' || (select count(*) from audit_events)::text as f`;
    return String(row.f);
  };

  beforeAll(async () => {
    const adminUrl = pgAdminUrl();
    admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
    sql = postgres(url, { max: 1, onnotice: () => {} });
    dir = await mkdtemp(path.join(tmpdir(), "preview-m9-"));
    await sql.unsafe(await readFile(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
    const files = (await readdir(path.join(ROOT, "supabase/migrations"))).filter((f) => f.endsWith(".sql") && !f.includes("live_drafts")).sort();
    for (const f of files) await sql.unsafe(await readFile(path.join(ROOT, "supabase/migrations", f), "utf8"));
    parts = await statements();
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
    await rm(dir, { recursive: true, force: true });
  });

  it("part 1 on a fresh project: every check ok; it changes nothing", async () => {
    const before = await fingerprint();
    const rows = await sql.unsafe(parts[0]);
    expect(rows.map((r) => [Number(r.n), r.result])).toEqual(Array.from({ length: 10 }, (_, i) => [i + 1, "ok"]));
    expect(await fingerprint()).toBe(before);
  });

  it("part 2 lists the synthetic organisations; part 1 stops on a real organisation", async () => {
    const [{ id: orgId }] = (await sql`insert into organizations (name) values ('SYNTHETIC TEST — Distributor A') returning id`) as unknown as { id: string }[];
    const userId = randomUUID();
    await sql`insert into auth.users (id, email) values (${userId}, 'kirana-synthetic-a@example.com')`;
    await sql`insert into memberships (org_id, user_id, role) values (${orgId}, ${userId}, 'owner')`;
    expect((await sql.unsafe(parts[1])).map((r) => [r.organisation, Number(r.members)])).toEqual([["SYNTHETIC TEST — Distributor A", 1]]);
    expect((await sql.unsafe(parts[0])).find((r) => Number(r.n) === 8)!.result).toBe("ok");
    await sql`insert into organizations (name) values ('Some Real Distributor')`;
    expect((await sql.unsafe(parts[0])).find((r) => Number(r.n) === 8)).toMatchObject({ actual: "1", result: "STOP" });
    await sql`delete from organizations where name = 'Some Real Distributor'`;
  });

  it("part 3 after a reading: one row per document with its counts, nothing in another organisation", async () => {
    const [{ id: orgId }] = (await sql`select id from organizations where name like 'SYNTHETIC TEST%' limit 1`) as unknown as { id: string }[];
    const [{ user_id: userId }] = (await sql`select user_id from memberships where org_id = ${orgId}`) as unknown as { user_id: string }[];
    const repo = PostgresRepository.connect(url);
    const s = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: new FixtureExtractor() }).forActor({ orgId, userId });
    const b = await s.upload({ bytes: PNG, originalName: "synthetic-slip.png" });
    await (await s.startReading(b.id)).finish();
    await repo.close();
    const [row] = await sql.unsafe(parts[2]);
    expect(row).toMatchObject({ document: "synthetic-slip.png", status: "in_review" });
    expect(Number(row.extractions)).toBe(1);
    expect(Number(row.understood_events)).toBe(1);
    expect(Number(row.draft_orders)).toBe(0);
    expect(Number(row.rows_in_another_org)).toBe(0);
    expect(Number(row.delayed_steps)).toBe(0);
  });
});
