import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { draftIdFor, retailerIdFor } from "@/domain/live-drafts";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { Extractor } from "./ports";
import { BatchService } from "./service";

/**
 * D-120 (Phase 5, P5.1): with LIVE_DRAFTS on, the Persistence Service saves each document's retailer-wise drafts and the
 * retailer and product records they use whenever the document's review is saved; approval locks them. Off: nothing
 * changes. Local store; the same rules on PostgreSQL in adapters/live-drafts-postgres.test.ts.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const unclear = (raw: string) => ({ status: "unclear" as const, value: null, raw });
const row = (p: string, q: ReturnType<typeof f> | ReturnType<typeof unclear>, u = "pcs") => ({ product_name: f(p), quantity: q, unit: f(u), selling_rate: none, discount_or_scheme: none });
const slip = (groups: { name: ReturnType<typeof f> | ReturnType<typeof unclear>; rows: ReturnType<typeof row>[] }[]): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: groups.map((g) => ({ retailer_name: g.name, delivery_date_or_instructions: none, rows: g.rows })),
  unassigned_rows: [],
  document_notes: [],
});
const CLEAN = slip([
  { name: f("Raju General Store"), rows: [row("Maggi Masala 70g", f("40")), row("Parle-G 100g", f("24"))] },
  { name: f("Patel Kirana Store"), rows: [row("Tata Salt 1kg", f("10"), "kg")] },
]);
const ANITA = { userId: "anita", orgId: "org-a" };
const BHARAT = { userId: "bharat", orgId: "org-b" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "live-drafts-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(answers: ExtractionOutput[] | ((n: number) => ExtractionOutput | Promise<ExtractionOutput>), opts: { live?: boolean } = {}) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  let n = 0;
  const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: async () => (typeof answers === "function" ? answers(++n) : answers[Math.min(n++, answers.length - 1)]) };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, sleep: async () => {}, liveDrafts: opts.live ?? true });
  return { repo, a: service.forActor(ANITA), b: service.forActor(BHARAT) };
}
async function readDoc(s: ReturnType<BatchService["forActor"]>, n = 0) {
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await (await s.startReading(b.id, { allowPaid: true })).finish();
  return b.id;
}
const draftsOf = async (s: ReturnType<BatchService["forActor"]>, id: string) => (await s.persisted())!.drafts.filter((d) => d.batchId === id).sort((x, y) => (x.header.partyName ?? "").localeCompare(y.header.partyName ?? ""));
const resolvePlacements = async (s: ReturnType<BatchService["forActor"]>, id: string) => {
  for (const issue of (await s.view(id)).issues) if (issue.code === "RETAILER_NOT_CONFIRMED") await s.answerPlacement(id, { target: issue.groupId!, choice: { kind: "new" }, expectedRevision: (await s.view(id)).batch.revision });
};

describe("drafts are saved when a reading is saved (D-120)", () => {
  it("one draft per retailer section with its lines; retailer and product records saved unconfirmed; nothing approved", async () => {
    const { a } = setup([CLEAN]);
    const id = await readDoc(a);
    const drafts = await draftsOf(a, id);
    expect(drafts.map((d) => [d.header.partyName, d.reviewState, d.lines.map((l) => [l.itemName, l.qnty, l.unit, l.matchState])])).toEqual([
      ["Patel Kirana Store", "ready", [["Tata Salt 1kg", 10, "kg", "new"]]],
      ["Raju General Store", "ready", [["Maggi Masala 70g", 40, "piece", "new"], ["Parle-G 100g", 24, "piece", "new"]]],
    ]);
    const persisted = (await a.persisted())!;
    expect(persisted.retailers.map((r) => [r.name, r.status]).sort()).toEqual([["Patel Kirana Store", "unconfirmed"], ["Raju General Store", "unconfirmed"]]);
    expect(drafts.every((d) => d.retailerId !== null)).toBe(true);
    expect((await a.orders()).orders).toEqual([]); // approved orders: none — approval is a person's
    const events = (await a.audit(id)) as { action: string; after: Record<string, unknown> }[];
    expect(events.find((e) => e.action === "drafts_saved")!.after).toMatchObject({ retailerRecordsCreated: 2, productRecordsCreated: 3 });
  });

  it("unclear values: the draft needs clarification, the value stays empty, nothing is guessed; a correction makes it ready", async () => {
    const { a } = setup([slip([{ name: f("Raju General Store"), rows: [row("Maggi Masala 70g", unclear("4?"))] }])]);
    const id = await readDoc(a);
    let [draft] = await draftsOf(a, id);
    expect(draft.reviewState).toBe("needs_clarification");
    expect(draft.lines[0]).toMatchObject({ qnty: null, matchState: "needs_clarification" });
    const view = await a.view(id);
    await a.edit(id, { op: "set_row_field", rowId: view.batch.review!.rows[0].id, field: "quantity", status: "present", value: "40" } as never, view.batch.revision);
    [draft] = await draftsOf(a, id);
    expect(draft).toMatchObject({ reviewState: "ready", basedOnRevision: (await a.view(id)).batch.revision });
    expect(draft.lines[0]).toMatchObject({ qnty: 40, matchState: "new" });
  });

  it("a look-alike of a retailer on record creates and links NO record until a person chooses", async () => {
    const { a } = setup([CLEAN, slip([{ name: f("Raju Store"), rows: [row("Maggi Masala 70g", f("12"))] }])]);
    await readDoc(a, 1);
    const second = await readDoc(a, 2);
    const [draft] = await draftsOf(a, second);
    expect(draft).toMatchObject({ reviewState: "needs_clarification", retailerId: null, header: { partyName: "Raju Store" } });
    expect((await a.persisted())!.retailers.map((r) => r.name)).not.toContain("Raju Store");
  });

  it("the same retailer on two documents is ONE record; each document keeps its own draft", async () => {
    const { a } = setup([CLEAN, slip([{ name: f("Raju General Store"), rows: [row("Maggi Masala 70g", f("6"))] }])]);
    const first = await readDoc(a, 1);
    const second = await readDoc(a, 2);
    const raju = (await a.persisted())!.retailers.filter((r) => r.name === "Raju General Store");
    expect(raju).toHaveLength(1);
    const ids = [...(await draftsOf(a, first)), ...(await draftsOf(a, second))].filter((d) => d.header.partyName === "Raju General Store");
    expect(new Set(ids.map((d) => d.id)).size).toBe(2);
    expect(ids.every((d) => d.retailerId === raju[0].id)).toBe(true);
  });

  it("lines never move between retailers: each draft holds exactly its own section's lines", async () => {
    const { a } = setup([CLEAN]);
    const id = await readDoc(a);
    const review = (await a.view(id)).batch.review!;
    for (const d of await draftsOf(a, id)) {
      const own = review.rows.filter((r) => r.groupId === d.retailerGroupId).map((r) => r.id);
      expect(d.lines.map((l) => l.sourceRowId)).toEqual(own);
    }
  });

  it("approval locks the same drafts (same ids, nothing new), makes their records active, and keeps them through later saves", async () => {
    const { a, repo } = setup([CLEAN]);
    const id = await readDoc(a);
    await resolvePlacements(a, id);
    const before = (await draftsOf(a, id)).map((d) => d.id).sort();
    const view = await a.confirm(id, (await a.view(id)).batch.revision);
    expect(view.orders.map((o) => o.id).sort()).toEqual(before);
    const after = await draftsOf(a, id);
    expect(after.map((d) => d.reviewState)).toEqual(["approved", "approved"]);
    expect(after.map((d) => d.id).sort()).toEqual(before);
    expect((await a.persisted())!.retailers.every((r) => r.status === "active")).toBe(true);
    expect(Object.keys((await repo.listLiveDrafts(ANITA.orgId)))).toHaveLength(2);
    // Approving again is the same result (D-015), nothing duplicated.
    await a.confirm(id, view.batch.revision);
    expect((await repo.listLiveDrafts(ANITA.orgId))).toHaveLength(2);
  });

  it("an approval with something still unclear is refused, and nothing changes", async () => {
    const { a } = setup([slip([{ name: f("Raju General Store"), rows: [row("Maggi Masala 70g", unclear("4?"))] }])]);
    const id = await readDoc(a);
    await expect(a.confirm(id, (await a.view(id)).batch.revision)).rejects.toMatchObject({ code: "BLOCKING_ISSUES" });
    expect((await draftsOf(a, id))[0].reviewState).toBe("needs_clarification");
  });

  it("cancelling the document removes its unapproved drafts; records stay", async () => {
    const { a } = setup([CLEAN]);
    const id = await readDoc(a);
    await a.cancel(id);
    expect(await draftsOf(a, id)).toEqual([]);
    expect((await a.persisted())!.retailers).toHaveLength(2);
  });

  it("a failed reading saves no draft and no record", async () => {
    const { a } = setup(() => Promise.reject(Object.assign(new Error("busy"), { status: 503 })));
    const id = await readDoc(a);
    expect((await a.view(id)).batch.status).toBe("extraction_failed");
    expect(await draftsOf(a, id)).toEqual([]);
    expect((await a.persisted())!.retailers).toEqual([]);
  });

  it("saving the same review again writes the same rows (derived ids), never new ones", async () => {
    const { a, repo } = setup([CLEAN]);
    const id = await readDoc(a);
    const first = await draftsOf(a, id);
    const view = await a.view(id);
    // A no-op save path: answering a placement that is already decided rewrites the same plan.
    await a.edit(id, { op: "set_row_field", rowId: view.batch.review!.rows[0].id, field: "quantity", status: "present", value: "40" } as never, view.batch.revision);
    const second = await draftsOf(a, id);
    expect(second.map((d) => d.id)).toEqual(first.map((d) => d.id));
    expect(first.map((d) => d.id)).toEqual(first.map((d) => draftIdFor(id, d.retailerGroupId)));
    expect((await a.persisted())!.retailers.map((r) => r.id).sort()).toEqual(["Patel Kirana Store", "Raju General Store"].map((n) => retailerIdFor(ANITA.orgId, n.toLowerCase())).sort());
    expect(await repo.listLiveDrafts(ANITA.orgId)).toHaveLength(2);
  });

  it("organisations are isolated: another organisation sees none of these drafts or records", async () => {
    const { a, b } = setup([CLEAN]);
    await readDoc(a);
    expect((await b.persisted())!).toEqual({ drafts: [], retailers: [] });
  });
});

describe("with LIVE_DRAFTS off nothing changes (D-120)", () => {
  it("no drafts until approval, approval creates them as before, and the new API fields are absent", async () => {
    const { a, repo } = setup([CLEAN], { live: false });
    const id = await readDoc(a);
    expect(await a.persisted()).toBeNull();
    expect(await repo.listLiveDrafts(ANITA.orgId)).toEqual([]);
    expect(await repo.getCatalogue(ANITA.orgId)).toEqual({ retailers: [], products: [], retailerAliases: {}, productAliases: {} });
    await resolvePlacements(a, id);
    const view = await a.confirm(id, (await a.view(id)).batch.revision);
    expect(view.orders).toHaveLength(2);
    expect((await repo.getCatalogue(ANITA.orgId)).retailers).toEqual([]);
  });
});
