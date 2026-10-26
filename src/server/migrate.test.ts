import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./adapters/pg-test-db";
import { SupabaseDocumentStorage, type StorageBucket } from "./adapters/supabase-storage";
import { FixtureExtractor } from "./extractors/fixture";
import { applyMigration, loadLocalSource, planMigration, verifyMigration, type IdMaps } from "./migrate";
import { BatchService } from "./service";
import { RuleBasedInterpreter } from "./voice/offline";

/** Local JSON store → Supabase (PostgreSQL + Storage). Storage is an in-memory bucket; the database is real. */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", "pkt"), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Maggi 70g", "10")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Tata Salt 1kg", "20")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const DEV = { userId: "dev-user", orgId: "dev-org" };

function memoryBucket() {
  const objects = new Map<string, Uint8Array>();
  const bucket: StorageBucket = {
    upload: async (p, body, o) => (objects.has(p) && !o.upsert ? { error: { message: "The resource already exists", statusCode: "409" } } : (objects.set(p, body), { error: null })),
    download: async (p) => (objects.has(p) ? { data: new Blob([new Uint8Array(objects.get(p)!)]), error: null } : { data: null, error: { message: "Object not found", statusCode: "404" } }),
    remove: async (ps) => (ps.forEach((p) => objects.delete(p)), { error: null }),
  };
  return { objects, storage: new SupabaseDocumentStorage(bucket) };
}

describe.skipIf(!pgAdminUrl())("migration from the local store to Supabase", () => {
  let db: TestDatabase;
  let dir: string;
  let maps: IdMaps;
  let target: { orgId: string; userId: string };
  let bucket: ReturnType<typeof memoryBucket>;
  let ids: { approved: string; reviewing: string; orderIds: string[] };

  beforeAll(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(path.join(tmpdir(), "migrate-"));
    // A local workspace used the way it is today (dev identity): one approved document with a correction,
    // an applied and a waiting proposal; one document still under review.
    const local = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "documents")),
      repo: new JsonFileRepository(path.join(dir, "db.json")),
      extractor: new FixtureExtractor(SLIP),
      interpreter: new RuleBasedInterpreter(),
    }).forActor(DEV);
    const b1 = await local.runExtraction((await local.upload({ bytes: PNG(1), originalName: "monday.png" })).id);
    const r1 = await local.edit(b1.id, { op: "set_row_field", rowId: b1.review!.rows[0].id, field: "quantity", status: "present", value: "12" }, b1.revision, "edit-11111111");
    const p = await local.interpretCommand(b1.id, { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-11111111" });
    if (p.status !== "proposal_created") throw new Error("expected a proposal");
    await local.confirmProposal(b1.id, p.proposal.id, { confirmedValue: "21" }); // exact number (D-033)
    const approved = await local.confirm(b1.id, (await local.view(b1.id)).batch.revision);
    const b2 = await local.runExtraction((await local.upload({ bytes: PNG(2), originalName: "tuesday.png" })).id);
    await local.interpretCommand(b2.id, { text: "change the maggi quantity for Sharma General Store to 3" });
    ids = { approved: b1.id, reviewing: b2.id, orderIds: approved.orders.map((o) => o.id) };
    expect(r1.revision).toBe(b1.revision + 1);

    target = await db.addAccount("Migrated Distributor");
    maps = { orgs: { "dev-org": target.orgId }, users: { "dev-user": target.userId } };
    bucket = memoryBucket();
  });
  afterAll(async () => {
    await db?.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses to write anything while legacy ids are not mapped to real Supabase ids", async () => {
    const source = await loadLocalSource(dir);
    const report = await applyMigration(source, { orgs: {}, users: {} }, { repo: db.repo, storage: bucket.storage });
    expect(report.problems.join("\n")).toMatch(/--map-org dev-org=<uuid>/);
    expect(report.problems.join("\n")).toMatch(/--map-user dev-user=<uuid>/);
    expect(report.documents.copied).toBe(0);
    expect(bucket.objects.size).toBe(0);
    expect((await db.sql`select count(*)::int as n from batches`)[0].n).toBe(0);
  });

  it("plans, copies and verifies everything; the copy then works as the live data", async () => {
    const source = await loadLocalSource(dir);
    const plan = await planMigration(source, maps);
    expect(plan.problems).toEqual([]);
    expect(plan.documents.total).toBe(2);

    const report = await applyMigration(source, maps, { repo: db.repo, storage: bucket.storage });
    expect(report.problems).toEqual([]);
    expect(report.documents).toMatchObject({ copied: 2, failed: 0 });
    expect(report.files.uploaded).toBe(2);
    expect(report.proposals).toBe(2);
    expect(await verifyMigration(source, maps, { repo: db.repo, storage: bucket.storage })).toEqual([]);

    // Through the service, as the mapped user: same documents, orders, audit trail and waiting proposal.
    const live = new BatchService({ storage: bucket.storage, repo: db.repo, extractor: new FixtureExtractor(SLIP), interpreter: new RuleBasedInterpreter() }).forActor(target);
    expect((await live.list()).map((b) => b.id).sort()).toEqual([ids.approved, ids.reviewing].sort());
    const v = await live.view(ids.approved);
    expect(v.batch.status).toBe("populated");
    expect(v.orders.map((o) => o.id).sort()).toEqual([...ids.orderIds].sort());
    expect((await live.audit(ids.approved)).every((e) => e.orgId === target.orgId)).toBe(true);
    expect((await live.openProposals(ids.reviewing)).proposals).toHaveLength(1);
    expect([...(await live.document(ids.approved)).bytes]).toEqual([...PNG(1)]);
    // Retry protection survives the move: the approval and the request ids are still known.
    const again = await live.confirm(ids.approved, v.batch.population!.revision);
    expect(again.orders).toHaveLength(2);
    expect((await db.sql`select count(*)::int as n from draft_orders`)[0].n).toBe(2);
  });

  it("can be re-run safely: nothing is copied twice", async () => {
    const source = await loadLocalSource(dir);
    const report = await applyMigration(source, maps, { repo: db.repo, storage: bucket.storage });
    expect(report.documents).toMatchObject({ copied: 0, alreadyPresent: 2, failed: 0 });
    expect(report.files).toMatchObject({ uploaded: 0, alreadyPresent: 2 });
    const counts = await db.sql`select (select count(*)::int from batches) b, (select count(*)::int from audit_events) e, (select count(*)::int from proposals) p`;
    expect(counts[0].b).toBe(2);
    expect(await verifyMigration(source, maps, { repo: db.repo, storage: bucket.storage })).toEqual([]);
    expect(counts[0].p).toBe(2);
  });

  it("reports a damaged local file and never overwrites a different stored file; the local data is untouched", async () => {
    const before = await readFile(path.join(dir, "db.json"), "utf8");
    const source = await loadLocalSource(dir);
    const key = source.db.batches[ids.reviewing].document.storageKey;
    await writeFile(path.join(dir, "documents", key), Buffer.from("tampered"));
    const plan = await planMigration(await loadLocalSource(dir), maps);
    expect(plan.problems.join("\n")).toMatch(/does not match its recorded SHA-256/);
    const report = await applyMigration(await loadLocalSource(dir), maps, { repo: db.repo, storage: bucket.storage });
    expect(report.documents.failed).toBe(1);
    expect([...bucket.objects.get(key)!]).toEqual([...PNG(2)]); // the good copy stays
    expect(await readFile(path.join(dir, "db.json"), "utf8")).toBe(before);
  });
});
