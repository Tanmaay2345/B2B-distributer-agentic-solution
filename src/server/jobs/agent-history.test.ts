import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { agentActivity } from "@/domain/agent-activity";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import type { Extractor } from "../ports";
import { BatchService, PROGRESS_WINDOW_MS, ServiceError } from "../service";

/**
 * 2026-11-23: the Retailer page shows agents only where they really ran. Driven through the real service, runner and
 * local repository: a job reading records its agents' steps and the view keeps them as history (after a reload, on an
 * older document, for a duplicate upload); a reading without a job is "legacy" with no agent; a duplicate upload starts
 * nothing; one document never has two active jobs and an approval never makes orders twice.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string) => ({ product_name: f(product), quantity: f(qty), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
/** The controlled test document: one retailer, three products. */
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: f("Tomorrow"), rows: [row("Maggi Masala 70g", "40"), row("Parle-G 100g", "24"), row("Tata Salt 1kg", "10")] }],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n = 0) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };

let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "agent-history-"));
  clock = new Date("2026-11-23T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(opts: { jobs: boolean; orgs?: string[] }) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  let reads = 0;
  const extractor: Extractor = { provider: "test-gemini", model: "g-1", demo: false, extract: async () => (reads++, SLIP) };
  const service = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo,
    extractor,
    now: () => clock,
    sleep: async () => {},
    documentJobs: opts.jobs,
    documentJobsOrgs: opts.orgs ? new Set(opts.orgs) : undefined,
    sectionChecks: "all",
  });
  return { repo, s: service.forActor(ANITA), reads: () => reads };
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof ServiceError ? e.code : String(e)));

describe("agent activity comes only from real job steps (2026-11-23)", () => {
  it("a job reading: every agent step ran, in the job, and the view says 'agents' with their recorded results", async () => {
    const { repo, s } = setup({ jobs: true });
    const batch = await s.upload({ bytes: PNG(1), originalName: "one-retailer-three-products.png" });
    await s.runExtraction(batch.id);
    const [{ steps }] = await repo.listJobs(ANITA.orgId, batch.id);
    expect(steps.map((x) => `${x.step}:${x.status}`).sort()).toEqual(["consolidate:succeeded", "identify_retailer:succeeded", "read_document:succeeded", "recognise_products:succeeded", "save_reading:succeeded"]);
    const v = await s.view(batch.id);
    expect(v.workflow).toBe("agents");
    expect(v.progressLive).toBe(true);
    const rows = Object.fromEntries(agentActivity(v.progress).map((r) => [r.agent, r]));
    expect(Object.keys(rows)).toEqual(["reader", "retailer", "products", "combine", "save"]);
    expect(rows.retailer.detail).toContain("Raju General Store");
    expect(rows.products.detail).toContain("3 checked against your product list");
    expect(Object.values(rows).every((r) => r.state === "done")).toBe(true);
  });

  it("history: long after the reading (a reload, an older document) the same recorded steps are still shown, but are no longer news", async () => {
    const { s } = setup({ jobs: true });
    const batch = await s.upload({ bytes: PNG(2), originalName: "older.png" });
    await s.runExtraction(batch.id);
    const fresh = await s.view(batch.id);
    clock = new Date(clock.getTime() + PROGRESS_WINDOW_MS + 24 * 60 * 60_000);
    const later = await s.view(batch.id);
    expect(later.workflow).toBe("agents");
    expect(later.progressLive).toBe(false);
    // The drafts count is a live-only detail; everything else is the identical, stored history.
    expect(later.progress.map((e) => e.id)).toEqual(fresh.progress.map((e) => e.id));
    expect(agentActivity(later.progress).map((r) => `${r.agent}:${r.state}`)).toEqual(["reader:done", "retailer:done", "products:done", "combine:done", "save:done"]);
  });

  it("a reading without a job (organisation outside DOCUMENT_JOBS_ORGS) is 'legacy': no job, and no agent at all besides the save", async () => {
    const { repo, s } = setup({ jobs: true, orgs: ["some-other-org"] });
    const batch = await s.upload({ bytes: PNG(3), originalName: "legacy.png" });
    await s.runExtraction(batch.id);
    expect(await repo.listJobs(ANITA.orgId, batch.id)).toEqual([]);
    const v = await s.view(batch.id);
    expect(v.workflow).toBe("legacy");
    // A finished legacy reading keeps no stages (D-109): only its committed save is on record.
    expect(agentActivity(v.progress).map((r) => r.agent)).toEqual(["save"]);
  });

  it("jobs off altogether: also 'legacy'; a document never read has no workflow at all", async () => {
    const { s } = setup({ jobs: false });
    const unread = await s.upload({ bytes: PNG(4), originalName: "unread.png" });
    expect((await s.view(unread.id)).workflow).toBeNull();
    await s.runExtraction(unread.id);
    expect((await s.view(unread.id)).workflow).toBe("legacy");
  });

  it("a duplicate upload stores nothing, starts no job and reads nothing; the original's recorded steps stay as they were", async () => {
    const { repo, s, reads } = setup({ jobs: true });
    const batch = await s.upload({ bytes: PNG(5), originalName: "dup.png" });
    await s.runExtraction(batch.id);
    const before = await repo.listJobs(ANITA.orgId, batch.id);
    const readsBefore = reads();
    const err = await s.upload({ bytes: PNG(5), originalName: "dup-again.png" }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.code).toBe("DUPLICATE_DOCUMENT");
    expect(err.details).toMatchObject({ batchId: batch.id });
    expect(reads()).toBe(readsBefore);
    expect((await repo.listBatches(ANITA.orgId)).length).toBe(1);
    const after = await repo.listJobs(ANITA.orgId, batch.id);
    expect(after.map((j) => j.job.id)).toEqual(before.map((j) => j.job.id));
    expect(after[0].steps.map((x) => x.attempt)).toEqual(before[0].steps.map((x) => x.attempt));
    // The page opened for the duplicate shows exactly these recorded steps.
    expect((await s.view(batch.id)).workflow).toBe("agents");
  });

  it("no duplicate jobs: a second read of a document already read is refused and adds no job", async () => {
    const { repo, s, reads } = setup({ jobs: true });
    const batch = await s.upload({ bytes: PNG(6), originalName: "twice.png" });
    await s.runExtraction(batch.id);
    expect(await code(s.startReading(batch.id, { allowPaid: true }))).not.toBe("ok");
    expect((await repo.listJobs(ANITA.orgId, batch.id)).length).toBe(1);
    expect(reads()).toBe(1);
  });

  it("no duplicate orders: approving twice makes one set of order drafts", async () => {
    const { s } = setup({ jobs: true });
    const batch = await s.upload({ bytes: PNG(7), originalName: "approve.png" });
    await s.runExtraction(batch.id);
    const v = await s.view(batch.id);
    const done = await s.confirm(batch.id, v.batch.revision);
    const orders = done.orders.map((o) => o.id);
    expect(orders.length).toBe(1);
    // A repeat of the same approval may be answered again (a lost answer), but it never makes new orders.
    const again = await s.confirm(batch.id, v.batch.revision).catch((e) => e);
    if (!(again instanceof ServiceError)) expect(again.orders.map((o: { id: string }) => o.id)).toEqual(orders);
    const third = await s.confirm(batch.id, done.batch.revision).catch((e) => e);
    if (!(third instanceof ServiceError)) expect(third.orders.map((o: { id: string }) => o.id)).toEqual(orders);
    expect((await s.view(batch.id)).orders.map((o) => o.id)).toEqual(orders);
    expect((await s.view(batch.id)).batch.population?.orderIds).toEqual(orders);
  });
});
