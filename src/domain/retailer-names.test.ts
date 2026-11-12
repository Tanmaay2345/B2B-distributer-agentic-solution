import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { FixtureExtractor } from "@/server/extractors/fixture";
import { BatchService } from "@/server/service";
import { toReviewState, type ExtractionOutput } from "./extraction";
import { understandDocument } from "./integration";
import { retailerNamesAlike } from "./names";
import { retailerKey, stripListMarker } from "./retailers";
import { validateReview } from "./validation";

/**
 * D-111: in the D-110 Production test Gemini read every store with the slip's list number ("4) Raju General Store"),
 * so no name was exactly right and the fourth was asked about as a look-alike of the existing "Raju General Store".
 * The numbering is not part of a store's name; a number that is, is kept; and two different stores are never merged.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string, unit: string) => ({ product_name: f(product), quantity: f(qty), unit: f(unit), selling_rate: none, discount_or_scheme: none });
/** What Gemini returned for SYNTHETIC-TEST-D110-four-retailers.png in D-110: numbered names, 17 correct lines. */
const D110 = [
  { name: "Shiv Shakti General Store", rows: [["Parle-G 70g", "12", "box"], ["Tata Salt 1kg", "20", "pkt"], ["Surf Excel 500g", "6", "pkt"], ["Dettol Soap 75g", "18", "pcs"]] },
  { name: "Patel Kirana Store", rows: [["Aashirvaad Atta 5kg", "8", "bag"], ["Fortune Oil 1L", "10", "pcs"], ["Red Label Tea 250g", "15", "pkt"], ["Lizol 500ml", "4", "pcs"]] },
  { name: "Maa Durga Stores", rows: [["Colgate 100g", "24", "pcs"], ["Lifebuoy Soap 100g", "30", "pcs"], ["Vim Bar 150g", "16", "pcs"], ["Horlicks 500g", "5", "box"]] },
  { name: "Raju General Store", rows: [["Maggi Masala 70g", "40", "pcs"], ["Good Day 100g", "25", "pkt"], ["Kurkure 90g", "14", "pkt"], ["Pepsodent 150g", "9", "pcs"], ["Bournvita 500g", "3", "box"]] },
];
const read = (marker: (i: number) => string): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: D110.map((r, i) => ({ retailer_name: f(`${marker(i + 1)}${r.name}`), delivery_date_or_instructions: none, rows: r.rows.map(([p, q, u]) => row(p, q, u)) })),
  unassigned_rows: [],
  document_notes: [],
});
const AS_READ = read((n) => `${n}) `);
const UNITS: Record<string, string> = { pkt: "packet", pcs: "piece", box: "box", bag: "bag" };
let n = 0;
const reviewOf = (output: ExtractionOutput, known: string[] = []) => understandDocument(toReviewState(output, () => `id-${++n}`), output, { knownRetailers: known, earlier: [] });

describe("list numbering is not part of a store's name (D-111)", () => {
  it.each([
    ["1) Shiv Shakti General Store", "Shiv Shakti General Store"],
    ["2. Patel Kirana Store", "Patel Kirana Store"],
    ["3- Maa Durga Stores", "Maa Durga Stores"],
    ["4) Raju General Store", "Raju General Store"],
    ["(5) Gupta Kirana", "Gupta Kirana"],
    ["6: Annapurna Stores", "Annapurna Stores"],
    ["7] Sharma Traders", "Sharma Traders"],
    ["12 - New Bharat Kirana", "New Bharat Kirana"],
    ["2.Patel Kirana Store", "Patel Kirana Store"],
    ["• Shree Ganesh Kirana", "Shree Ganesh Kirana"],
    ["- Laxmi Provision", "Laxmi Provision"],
    ["   1)   Raju    General  Store  ", "Raju General Store"],
  ])("%j → %j", (written, name) => {
    expect(stripListMarker(written)).toBe(name);
  });

  it.each(["786 General Store", "7 Eleven Mart", "1st Choice Kirana", "3.5 Star Mart", "24-7 Mart", "99 Bazaar", "Raju General Store 2", "A.K. Traders", "Shop No. 12 Kirana"])(
    "a number that is part of the name stays: %j",
    (name) => {
      expect(stripListMarker(name)).toBe(name);
    },
  );

  it("only the leading marker goes, once: a numbered store whose name starts with a number keeps that number", () => {
    expect(stripListMarker("1) 786 General Store")).toBe("786 General Store");
    expect(stripListMarker("1)")).toBe("1)"); // nothing would be left: kept as written
  });

  it("the key a retailer is recognised by ignores the numbering, case and spacing", () => {
    expect(retailerKey("4) Raju General Store")).toBe(retailerKey("raju  general store"));
    expect(retailerKey("786 General Store")).not.toBe(retailerKey("General Store"));
  });
});

describe("the D-110 slip, as Gemini read it (D-111)", () => {
  it("all four names saved without the numbering; the literal reading stays in raw", () => {
    const review = toReviewState(AS_READ, () => `id-${++n}`);
    expect(review.groups.map((g) => g.retailerName.value)).toEqual(D110.map((r) => r.name));
    expect(review.groups.map((g) => g.retailerName.raw)).toEqual(D110.map((r, i) => `${i + 1}) ${r.name}`));
  });

  it("all 17 products under the right store, with the quantities and units as written", () => {
    const review = toReviewState(AS_READ, () => `id-${++n}`);
    const lines = review.groups.map((g) => [g.retailerName.value, review.rows.filter((r) => r.groupId === g.id).map((r) => [r.productName.value, r.quantity.value, r.unit.value])]);
    expect(lines).toEqual(D110.map((r) => [r.name, r.rows.map(([p, q, u]) => [p, Number(q), UNITS[u]])]));
    expect(review.rows).toHaveLength(17);
    expect(review.rows.every((r) => r.groupId !== null)).toBe(true);
  });

  it.each([
    ["1) ", (i: number) => `${i}) `],
    ["1. ", (i: number) => `${i}. `],
    ["1- ", (i: number) => `${i}- `],
  ])("numbered %j: the existing Raju General Store is recognised, the other three are new, and nothing is asked", (_, marker) => {
    const review = reviewOf(read(marker), ["Raju General Store"]);
    expect(review.understanding!.placements.map((p) => p.decision)).toEqual(["new", "new", "new", "known"]);
    expect(validateReview(review).filter((i) => i.code === "RETAILER_NOT_CONFIRMED")).toEqual([]);
  });

  it("a store saved earlier with its number (as D-110 left it) is the same store: no duplicate, no question", () => {
    const review = reviewOf(AS_READ, ["1) Shiv Shakti General Store", "4) Raju General Store"]);
    expect(review.understanding!.placements.map((p) => p.decision)).toEqual(["known", "new", "new", "known"]);
  });

  it("a genuinely different store is never merged: a look-alike is still asked about", () => {
    const review = reviewOf(AS_READ, ["Raju Kirana Store"]);
    const raju = review.understanding!.placements[3];
    expect(raju.decision).not.toBe("known");
    expect(retailerKey("4) Raju General Store")).not.toBe(retailerKey("Raju Kirana Store"));
    expect(retailerNamesAlike("4) Raju General Store", "Raju General Store")).toBe(true);
  });

  it("product names keep their numbers: only a store's name is cleaned", () => {
    const output = read((i) => `${i}) `);
    output.retailer_groups[0].rows[0] = row("1) Parle-G 70g", "12", "box");
    const review = toReviewState(output, () => `id-${++n}`);
    expect(review.rows[0].productName.value).toBe("1) Parle-G 70g");
  });
});

describe("through the server, as a reading is saved (D-111)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "retailer-names-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ANITA = { userId: "anita", orgId: "org-a" };
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

  it("the saved document has four clean names, all 17 lines, and nothing to confirm; a second copy recognises all four", async () => {
    const core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: new FixtureExtractor(AS_READ) });
    const a = core.forActor(ANITA);
    const first = await a.upload({ bytes: PNG, originalName: "SYNTHETIC-TEST-D110-four-retailers.png" });
    await a.runExtraction(first.id);
    const view = await a.view(first.id);
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(D110.map((r) => r.name));
    expect(view.batch.review!.rows.map((r) => [r.productName.value, r.quantity.value])).toEqual(D110.flatMap((r) => r.rows.map(([p, q]) => [p, Number(q)])));
    expect(view.issues.filter((i) => i.severity === "blocking")).toEqual([]);
    expect(view.orders).toEqual([]); // nothing is approved or populated by reading

    const second = await a.upload({ bytes: new Uint8Array([...PNG, 1]), originalName: "again.png" });
    await a.runExtraction(second.id);
    const again = await a.view(second.id);
    expect(again.batch.review!.understanding!.placements.map((p) => p.decision)).toEqual(["known", "known", "known", "known"]);
  });
});
