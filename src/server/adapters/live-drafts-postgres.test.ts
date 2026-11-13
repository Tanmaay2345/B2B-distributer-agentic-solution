import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { Extractor } from "../ports";
import { BatchService } from "../service";
import { LocalDocumentStorage } from "./local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./pg-test-db";
import { PostgresRepository } from "./postgres";

/**
 * D-120 on the real PostgreSQL schema: the Persistence Service's writes, separate connection pools (like separate
 * servers), the database's own guarantees, and a rehearsal of the migration on a database with approved drafts in it.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();
const ROOT = path.resolve(import.meta.dirname, "../../..");
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const unclear = (raw: string) => ({ status: "unclear" as const, value: null, raw });
const row = (p: string, q: ReturnType<typeof f> | ReturnType<typeof unclear>) => ({ product_name: f(p), quantity: q, unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi Masala 70g", f("40")), row("Parle-G 100g", unclear("2?4"))] },
    { retailer_name: f("Patel Kirana Store"), delivery_date_or_instructions: none, rows: [row("Tata Salt 1kg", f("10"))] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n & 255, n >> 8]);

describe.skipIf(!hasPostgres)("drafts saved at validation on PostgreSQL (D-120)", () => {
  let db: TestDatabase;
  let dir: string;
  let a: { orgId: string; userId: string };
  let b: { orgId: string; userId: string };
  let n = 0;
  const pools: PostgresRepository[] = [];
  const service = (extractor: Extractor = { provider: "test-reader", model: "t", demo: false, extract: async () => SLIP }) => {
    const repo = PostgresRepository.connect(db.url);
    pools.push(repo);
    return { repo, svc: new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, sleep: async () => {}, liveDrafts: true }) };
  };
  beforeAll(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(path.join(tmpdir(), "live-pg-"));
    a = await db.addAccount("Distributor A");
    b = await db.addAccount("Distributor B");
  });
  afterAll(async () => {
    for (const p of pools) await p.close();
    await db?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("a reading saves its drafts, lines and records in the document's transaction; approval locks them; RLS on every new table", async () => {
    const { svc } = service();
    const s = svc.forActor(a);
    const doc = await s.upload({ bytes: PNG(++n), originalName: "slip.png" });
    await (await s.startReading(doc.id, { allowPaid: true })).finish();
    const rows = await db.sql`select party_name, review_state, retailer_id is not null as linked, based_on_revision from draft_orders where batch_id = ${doc.id}::uuid order by party_name`;
    expect(rows.map((r) => [r.party_name, r.review_state, r.linked])).toEqual([["Patel Kirana Store", "ready", true], ["Raju General Store", "needs_clarification", true]]);
    const lines = await db.sql`select l.item_name, l.qnty, l.match_state from draft_order_lines l join draft_orders o on o.id = l.order_id where o.batch_id = ${doc.id}::uuid order by l.item_name`;
    expect(lines.map((l) => [l.item_name, l.qnty === null ? null : Number(l.qnty), l.match_state])).toEqual([["Maggi Masala 70g", 40, "new"], ["Parle-G 100g", null, "needs_clarification"], ["Tata Salt 1kg", 10, "new"]]);
    expect((await db.sql`select status from retailers where org_id = ${a.orgId}::uuid`).map((r) => r.status)).toEqual(["unconfirmed", "unconfirmed"]);
    // Fix the unclear quantity, confirm the new retailers, approve.
    let view = await s.view(doc.id);
    await s.edit(doc.id, { op: "set_row_field", rowId: view.batch.review!.rows.find((r) => r.quantity.status === "unclear")!.id, field: "quantity", status: "present", value: "24" } as never, view.batch.revision);
    for (const issue of (await s.view(doc.id)).issues) if (issue.code === "RETAILER_NOT_CONFIRMED") await s.answerPlacement(doc.id, { target: issue.groupId!, choice: { kind: "new" }, expectedRevision: (await s.view(doc.id)).batch.revision });
    view = await s.confirm(doc.id, (await s.view(doc.id)).batch.revision);
    expect((await db.sql`select review_state from draft_orders where batch_id = ${doc.id}::uuid`).map((r) => r.review_state)).toEqual(["approved", "approved"]);
    expect((await db.sql`select count(*)::int as c from draft_orders where batch_id = ${doc.id}::uuid`)[0].c).toBe(2);
    expect((await db.sql`select distinct status from retailers where org_id = ${a.orgId}::uuid`).map((r) => r.status)).toEqual(["active"]);
    expect(view.orders.map((o) => o.header.partyName).sort()).toEqual(["Patel Kirana Store", "Raju General Store"]);
    const rls = await db.sql`select relname, relrowsecurity from pg_class where relname in ('retailers', 'retailer_aliases', 'products', 'product_aliases') order by relname`;
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
    expect((await db.sql`select has_table_privilege('authenticated', 'public.retailers', 'insert') as i`)[0].i).toBe(false);
  });

  it("the database refuses an approved draft line without a quantity, whatever the application does", async () => {
    const [order] = await db.sql`select id from draft_orders where org_id = ${a.orgId}::uuid and review_state = 'approved' limit 1`;
    await expect(db.sql`update draft_order_lines set qnty = null where order_id = ${order.id}::uuid`).rejects.toThrow(/approved draft order needs/);
  });

  it("two servers saving the same document at once: one wins, no duplicate draft or record", async () => {
    const one = service();
    const doc = await one.svc.forActor(a).upload({ bytes: PNG(++n), originalName: "race.png" });
    await (await one.svc.forActor(a).startReading(doc.id, { allowPaid: true })).finish();
    const two = service();
    const view = await one.svc.forActor(a).view(doc.id);
    const rowId = view.batch.review!.rows[0].id;
    const results = await Promise.allSettled([
      one.svc.forActor(a).edit(doc.id, { op: "set_row_field", rowId, field: "quantity", status: "present", value: "41" } as never, view.batch.revision),
      two.svc.forActor(a).edit(doc.id, { op: "set_row_field", rowId, field: "quantity", status: "present", value: "42" } as never, view.batch.revision),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await db.sql`select count(*)::int as c from draft_orders where batch_id = ${doc.id}::uuid`)[0].c).toBe(2);
    expect((await db.sql`select count(*)::int as c from retailers where org_id = ${a.orgId}::uuid and name = 'Raju General Store'`)[0].c).toBe(1);
  });

  it("organisations are isolated", async () => {
    const { svc } = service();
    expect(await svc.forActor(b).persisted()).toEqual({ drafts: [], retailers: [] });
    expect((await svc.forActor(a).persisted())!.drafts.length).toBeGreaterThan(0);
  });
});

describe.skipIf(!hasPostgres)("the D-120 migration on a database with approved drafts", () => {
  const NEW = "20261114120000_live_drafts.sql";
  const name = `l_${randomUUID().replace(/-/g, "")}`;
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let forward: string;
  let back: string;
  let check: string;
  const SAME = ["draft_orders", "draft_order_lines", "retailers", "retailer_aliases", "products", "product_aliases"];
  const fingerprint = async () => {
    const tables = await sql`select schemaname, tablename from pg_tables where schemaname in ('public', 'auth', 'storage') and not (schemaname = 'public' and tablename = any(${SAME})) order by 1, 2`;
    const out: Record<string, string> = {};
    for (const t of tables) {
      const q = `${t.schemaname}."${t.tablename}"`;
      const [r] = await sql.unsafe(`select count(*)::text || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as f from ${q} x`);
      out[q] = String(r.f);
    }
    return out;
  };
  const orders = async () => (await sql`select id, party_name, batch_revision from draft_orders order by id`).map((r) => `${r.id}:${r.party_name}:${r.batch_revision}`);
  const lines = async () => (await sql`select order_id, s_no, item_name, qnty::text, unit from draft_order_lines order by order_id, s_no`).map((r) => Object.values(r).join(":"));
  const apply = (text: string) => sql.begin((tx) => tx.unsafe(text));
  beforeAll(async () => {
    const adminUrl = pgAdminUrl();
    admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${name}`);
    const url = adminUrl.replace(/\/[^/]*$/, `/${name}`);
    sql = postgres(url, { max: 1, onnotice: () => {} });
    dir = await mkdtemp(path.join(tmpdir(), "live-migration-"));
    await sql.unsafe(await readFile(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
    for (const f2 of (await readdir(path.join(ROOT, "supabase/migrations"))).filter((x) => x.endsWith(".sql") && x !== NEW).sort()) await sql.unsafe(await readFile(path.join(ROOT, "supabase/migrations", f2), "utf8"));
    forward = await readFile(path.join(ROOT, "supabase/migrations", NEW), "utf8");
    back = await readFile(path.join(ROOT, "supabase/manual/rollback-20261114120000.sql"), "utf8");
    check = await readFile(path.join(ROOT, "supabase/checks/before-20261114120000.sql"), "utf8");
    // An approved document with its drafts, written by the real service the way it runs today (no LIVE_DRAFTS).
    const [{ id: orgId }] = (await sql`insert into organizations (name) values ('Existing Distributor') returning id`) as unknown as { id: string }[];
    const userId = randomUUID();
    await sql`insert into auth.users (id, email) values (${userId}, 'existing@example.test')`;
    await sql`insert into memberships (org_id, user_id) values (${orgId}, ${userId})`;
    const repo = PostgresRepository.connect(url);
    const clean: ExtractionOutput = { ...SLIP, retailer_groups: SLIP.retailer_groups.map((g) => ({ ...g, rows: g.rows.map((r) => ({ ...r, quantity: f("5") })) })) };
    const extractor: Extractor = { provider: "test-reader", model: "t", demo: false, extract: async () => clean };
    const s = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor }).forActor({ orgId, userId });
    const d = await s.upload({ bytes: PNG(1), originalName: "existing.png" });
    await (await s.startReading(d.id, { allowPaid: true })).finish();
    for (const issue of (await s.view(d.id)).issues) if (issue.code === "RETAILER_NOT_CONFIRMED") await s.answerPlacement(d.id, { target: issue.groupId!, choice: { kind: "new" }, expectedRevision: (await s.view(d.id)).batch.revision });
    await s.confirm(d.id, (await s.view(d.id)).batch.revision);
    await repo.close();
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${name} with (force)`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("pre-check passes read-only; applying keeps every existing row and marks existing drafts approved and lines matched; rollback restores", async () => {
    const before = { fp: await fingerprint(), orders: await orders(), lines: await lines() };
    expect(before.orders.length).toBeGreaterThan(0);
    expect((await sql.unsafe(check)).map((r) => r.result)).toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
    await apply(forward);
    expect(await fingerprint()).toEqual(before.fp);
    expect(await orders()).toEqual(before.orders);
    expect(await lines()).toEqual(before.lines);
    expect((await sql`select distinct review_state from draft_orders`).map((r) => r.review_state)).toEqual(["approved"]);
    expect((await sql`select distinct match_state from draft_order_lines`).map((r) => r.match_state)).toEqual(["matched"]);
    await expect(apply(forward)).rejects.toBeTruthy();
    await apply(back);
    expect(await fingerprint()).toEqual(before.fp);
    expect(await orders()).toEqual(before.orders);
    expect(await lines()).toEqual(before.lines);
    expect((await sql`select count(*)::int as c from information_schema.columns where table_name = 'draft_orders' and column_name = 'review_state'`)[0].c).toBe(0);
  });

  it("a failure part-way applies nothing", async () => {
    await expect(apply(`${forward}\nselect 1 / 0;`)).rejects.toBeTruthy();
    expect((await sql`select count(*)::int as c from pg_tables where tablename = 'retailers'`)[0].c).toBe(0);
  });
});
