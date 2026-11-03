import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { retailerKey } from "@/domain/retailers";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import { BatchService } from "./service";

/**
 * Order list and retailers (D-062): read from the organisation's own approved draft orders and
 * documents in review. One order per retailer per document, never merged; no other organisation's
 * data; no approval as a side effect. Synthetic data only; no network.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Raju General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Colgate 100g", "24", "piece"), row("Dettol Soap 75g", "1", "box")] },
    { retailer_name: f("present", "Annapurna Stores"), delivery_date_or_instructions: f("missing"), rows: [row("Surf Excel 1kg", "4", "packet")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const A = { userId: "anita", orgId: "org-a" };
const B = { userId: "bina", orgId: "org-b" };
const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

let dir: string;
let core: BatchService;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "orders-retailers-"));
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
  });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

async function inReview(actor: typeof A, n: number, name = `slip-${n}.png`) {
  const s = core.forActor(actor);
  const b = await s.upload({ bytes: png(n), originalName: name });
  return s.runExtraction(b.id);
}

describe("orders()", () => {
  it("lists one draft per retailer per approved document, and documents in review separately", async () => {
    const s = core.forActor(A);
    const approved = await inReview(A, 1, "monday.png");
    await s.confirm(approved.id, approved.revision);
    const waiting = await inReview(A, 2, "tuesday.png");

    const { orders, awaitingReview } = await s.orders();
    expect(orders.map((o) => o.header.partyName).sort()).toEqual(["Annapurna Stores", "Raju General Store"]);
    expect(orders.every((o) => o.batchId === approved.id && o.status === "draft")).toBe(true);
    const raju = orders.find((o) => o.header.partyName === "Raju General Store")!;
    expect(raju.lines.map((l) => [l.itemName, l.qnty, l.unit])).toEqual([["Colgate 100g", 24, "piece"], ["Dettol Soap 75g", 1, "box"]]);
    expect(awaitingReview).toEqual([
      expect.objectContaining({ batchId: waiting.id, documentName: "tuesday.png", retailers: [{ name: "Raju General Store", lineCount: 2 }, { name: "Annapurna Stores", lineCount: 1 }], unassignedLines: 0 }),
    ]);
  });

  it("reading the list never approves anything", async () => {
    const s = core.forActor(A);
    const b = await inReview(A, 1);
    await s.orders();
    await s.retailers();
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    expect((await s.orders()).orders).toEqual([]);
  });

  it("another organisation sees none of it", async () => {
    const s = core.forActor(A);
    const b = await inReview(A, 1);
    await s.confirm(b.id, b.revision);
    expect(await core.forActor(B).orders()).toEqual({ orders: [], awaitingReview: [] });
    expect(await core.forActor(B).retailers()).toEqual([]);
  });
});

describe("retailers()", () => {
  it("groups orders and pending documents by name, ignoring case and spacing only", async () => {
    const s = core.forActor(A);
    const first = await inReview(A, 1, "monday.png");
    await s.confirm(first.id, first.revision);
    await inReview(A, 2, "tuesday.png");

    const retailers = await s.retailers();
    expect(retailers.map((r) => r.key).sort()).toEqual(["annapurna stores", "raju general store"]);
    const raju = retailers.find((r) => r.key === "raju general store")!;
    expect(raju.orders).toEqual([expect.objectContaining({ batchId: first.id, documentName: "monday.png", lineCount: 2 })]);
    expect(raju.pending).toEqual([expect.objectContaining({ documentName: "tuesday.png", lineCount: 2 })]);
  });

  it("does not merge different names", () => {
    expect(retailerKey("  Raju   General Store ")).toBe(retailerKey("raju general store"));
    expect(retailerKey("Raju Store")).not.toBe(retailerKey("Raju General Store"));
  });
});

describe("store directory (D-073): products and delivery notes per store, from existing records only", () => {
  it("adds up each store's products per unit across orders and documents in review; never mixes stores or units", async () => {
    const s = core.forActor(A);
    const approved = await inReview(A, 1, "monday.png");
    await s.confirm(approved.id, approved.revision);
    await inReview(A, 2, "tuesday.png");
    const retailers = await s.retailers();
    const raju = retailers.find((r) => r.key === "raju general store")!;
    const anna = retailers.find((r) => r.key === "annapurna stores")!;
    expect(raju.products).toEqual([
      { name: "Colgate 100g", unit: "piece", quantity: 48, lines: 2 },
      { name: "Dettol Soap 75g", unit: "box", quantity: 2, lines: 2 },
    ]);
    expect(anna.products).toEqual([{ name: "Surf Excel 1kg", unit: "packet", quantity: 8, lines: 2 }]);
    expect(raju.deliveryNotes).toEqual([]); // none written on these slips: nothing is filled in
  });

  it("keeps delivery notes as written, newest first; an unclear quantity is not added up", async () => {
    const slip: ExtractionOutput = {
      ...SLIP,
      retailer_groups: [
        { ...SLIP.retailer_groups[1], delivery_date_or_instructions: f("present", "Deliver before 10 am"), rows: [row("Surf Excel 1kg", "4", "packet"), { ...row("Surf Excel 1kg", "0", "packet"), quantity: { status: "unclear" as never, value: null, raw: "4?" } }] },
      ],
    };
    const svc = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs2")), repo: new JsonFileRepository(path.join(dir, "db2.json")), extractor: new FixtureExtractor(slip) });
    const s = svc.forActor(A);
    await s.runExtraction((await s.upload({ bytes: png(9), originalName: "notes.png" })).id);
    const [anna] = await s.retailers();
    expect(anna.deliveryNotes).toEqual(["Deliver before 10 am"]);
    expect(anna.products).toEqual([{ name: "Surf Excel 1kg", unit: "packet", quantity: null, lines: 2 }]);
  });
});
