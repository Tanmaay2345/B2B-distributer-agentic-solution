import { describe, expect, it } from "vitest";
import type { ExtractionOutput } from "./extraction";
import { toExtractionResult } from "./extraction-result";
import type { EarlierLine } from "./integration";
import { consolidate, identifyRetailer, recogniseProducts, type ProductFindings, type RetailerFinding } from "./section-agents";

/** D-123: the section agents and consolidation, pure. */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const unclear = (raw: string) => ({ status: "unclear" as const, value: null, raw });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: ReturnType<typeof f> | ReturnType<typeof unclear>, qty = "5", unit: ReturnType<typeof f> | typeof none = f("pcs")) => ({ product_name: product, quantity: f(qty), unit, selling_rate: none, discount_or_scheme: none });
const OUT: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("1) raju general store"), delivery_date_or_instructions: none, rows: [row(f("maggi masala 70g"), "5", none), row(unclear("P4rle"))] },
    { retailer_name: unclear("Pa?el"), delivery_date_or_instructions: none, rows: [row(f("Surf Excel 500g"))] },
    { retailer_name: f("Sharma Stores"), delivery_date_or_instructions: none, rows: [] },
  ],
  unassigned_rows: [row(f("Lux Soap"))],
  document_notes: [],
};
const line = (retailer: string, product: string, unit: string | null): EarlierLine => ({ retailerKey: retailer, product, unit, quantity: 1, rate: null, batchId: "b0", documentName: "old.png", at: "2026-11-01T00:00:00.000Z" });
const CTX = { knownRetailers: ["Raju General Store", "Sharma Store"], earlier: [line("raju general store", "Maggi Masala 70g", "box"), line("raju general store", "Maggi Masala 70g", "box"), line("someone else", "Surf Excel 500 g", "piece")], products: ["Lux Soap"] };
const result = () => toExtractionResult(structuredClone(OUT), { kind: "ocr", provider: "test-ocr", model: null, servedModel: null });

describe("Retailer Identification (D-123)", () => {
  it("exact (numbering, case and spacing aside), look-alike, new, unclear", () => {
    expect(identifyRetailer(OUT, 0, CTX)).toEqual({ section: 0, status: "exact", read: "1) raju general store", known: "Raju General Store", candidates: [] });
    expect(identifyRetailer(OUT, 1, CTX)).toMatchObject({ status: "unclear", read: "Pa?el", known: null });
    expect(identifyRetailer(OUT, 2, CTX)).toMatchObject({ status: "look_alike", candidates: ["Sharma Store"] });
    expect(identifyRetailer(OUT, 2, { knownRetailers: [] })).toMatchObject({ status: "new", candidates: [] });
    expect(() => identifyRetailer(OUT, 9, CTX)).toThrow();
  });
});

describe("Product Recognition (D-123)", () => {
  it("this retailer's products first; the unit only when every earlier line agrees, and only as a finding", () => {
    const found = recogniseProducts(OUT, 0, CTX);
    expect(found.rows).toEqual([
      { row: 0, status: "exact", read: "maggi masala 70g", known: "Maggi Masala 70g", candidates: [], usualUnit: "box" },
      { row: 1, status: "unclear", read: "P4rle", known: null, candidates: [], usualUnit: null },
    ]);
    expect(recogniseProducts(OUT, "unassigned", CTX).rows[0]).toMatchObject({ status: "exact", known: "Lux Soap" }); // a product record
  });
  it("one earlier line, or lines that disagree, give no usual unit", () => {
    const one = { ...CTX, earlier: [line("raju general store", "Maggi Masala 70g", "box")] };
    expect(recogniseProducts(OUT, 0, one).rows[0].usualUnit).toBeNull();
    const mixed = { ...CTX, earlier: [line("raju general store", "Maggi Masala 70g", "box"), line("raju general store", "Maggi Masala 70g", "case")] };
    expect(recogniseProducts(OUT, 0, mixed).rows[0].usualUnit).toBeNull();
  });
});

describe("Consolidation (D-123)", () => {
  const findings = () => ({ retailers: [0, 1, 2].map((i) => identifyRetailer(OUT, i, CTX)), products: [0, 1, 2].map((i) => recogniseProducts(OUT, i, CTX)).concat(recogniseProducts(OUT, "unassigned", CTX)) });

  it("exact matches take the record's spelling with what was read kept; look-alikes and usual units are notes only", () => {
    const { retailers, products } = findings();
    const { result: out, summary } = consolidate(result(), retailers, products);
    const g = out.output.retailer_groups;
    expect(g[0].retailer_name).toEqual({ status: "present", value: "Raju General Store", raw: "1) raju general store" });
    expect(g[0].rows[0].product_name).toEqual({ status: "present", value: "Maggi Masala 70g", raw: "maggi masala 70g" });
    expect(g[0].rows[0].unit).toEqual(none); // never filled in
    expect(g[1].retailer_name).toEqual(unclear("Pa?el")); // unclear stays unclear
    expect(g[2].retailer_name.value).toBe("Sharma Stores");
    expect(out.output.document_notes).toEqual([
      'Retailer "Sharma Stores" looks like "Sharma Store" on record: possibly misread. Check before approving.',
      '"raju general store": "Maggi Masala 70g" has no unit; this retailer has always ordered it in "box".',
    ]);
    expect(summary).toEqual({ adopted: 2, notes: 2, ignored: 0 });
  });

  it("a finding that does not fit the reading (other section, other text, missing) is ignored, never applied", () => {
    const { retailers, products } = findings();
    const wrong: RetailerFinding = { ...retailers[0], section: 2 }; // Raju's finding pointed at Sharma's section
    const stale: ProductFindings = { ...products[0], rows: products[0].rows.map((r) => ({ ...r, read: "something else" })) };
    const short: ProductFindings = { section: 1, rows: [] };
    const { result: out, summary } = consolidate(result(), [wrong, null], [stale, short, null]);
    expect(out.output.retailer_groups[2].retailer_name.value).toBe("Sharma Stores");
    expect(out.output.retailer_groups[0].rows[0].product_name.value).toBe("maggi masala 70g");
    expect(summary).toMatchObject({ adopted: 0, ignored: 6 });
    expect(out.output.retailer_groups.map((g) => g.rows.length)).toEqual([2, 1, 0]);
  });

  it("no finding at all: the reading as it was", () => {
    const r = result();
    expect(consolidate(r, [], []).result).toEqual(r);
  });
});
