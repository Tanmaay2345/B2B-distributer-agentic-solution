import { describe, expect, it } from "vitest";
import { ExtractionOutputSchema, toReviewState, type ExtractionOutput } from "./extraction";
import { normaliseUnit } from "./fields";
import { compareLine, doneMessage, integrationCounts, nextQuestion, understandDocument, understoodMessage, type EarlierLine, type IntegrationContext } from "./integration";
import { productNamesAlike, retailerNamesAlike } from "./names";
import { summariseRetailers } from "./retailers";
import type { Batch } from "./types";
import { settleUnderstanding } from "./review";
import { validateReview } from "./validation";

let n = 0;
const id = () => `id-${++n}`;
const f = (status: "present" | "missing" | "unclear", value: string | null = null, raw = value) => ({ status, value, raw });
const row = (name: string, qty = "4", rate: string | null = "50") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", "cs"), selling_rate: rate ? f("present", rate) : f("missing"), discount_or_scheme: f("missing") });
const output = (groups: [ReturnType<typeof f>, ReturnType<typeof row>[]][], unassigned: ReturnType<typeof row>[] = []): ExtractionOutput => ({
  is_sales_document: true,
  document_type: "order",
  retailer_groups: groups.map(([name, rows]) => ({ retailer_name: name, delivery_date_or_instructions: f("missing"), rows })),
  unassigned_rows: unassigned,
  document_notes: [],
});
const line = (retailerKey: string, product: string, quantity = 4, rate: number | null = 50): EarlierLine => ({ retailerKey, product, unit: normaliseUnit("cs"), quantity, rate, batchId: "old", documentName: "old.png", at: "2026-11-01T00:00:00.000Z" });
const context = (knownRetailers: string[], earlier: EarlierLine[] = []): IntegrationContext => ({ knownRetailers, earlier });
const understood = (o: ExtractionOutput, c: IntegrationContext) => understandDocument(toReviewState(o, id), o, c);

describe("names that could be the same store or product", () => {
  it.each([
    ["Raju Store", "Raju General Store"],
    ["Raju Genl Store", "Raju General Store"],
    ["Annapoorna Stores", "Annapurna Store"],
    ["Ramu General Store", "Raju General Store"], // similar-sounding: asked about, never assumed different or the same
  ])("%s / %s look alike", (a, b) => expect(retailerNamesAlike(a, b)).toBe(true));
  it("different stores do not", () => expect(retailerNamesAlike("New Bharat Kirana", "Annapurna Stores")).toBe(false));
  it("a pack size must agree exactly", () => {
    expect(productNamesAlike("Colgate 100g", "Colgate 200g")).toBe(false);
    expect(productNamesAlike("Colgate Paste 100g", "Colgat Paste 100g")).toBe(true);
  });
});

describe("where a retailer section belongs", () => {
  it("an exact name (case and spaces aside) is that retailer; a clear unknown name is a new one", () => {
    const r = understood(output([[f("present", "raju  general STORE"), [row("Maggi")]], [f("present", "New Bharat Kirana"), [row("Salt")]]]), context(["Raju General Store"]));
    expect(r.understanding!.placements.map((p) => p.decision)).toEqual(["known", "new"]);
    expect(nextQuestion(r)).toBeNull();
    expect(validateReview(r).filter((i) => i.code === "RETAILER_NOT_CONFIRMED")).toEqual([]);
  });

  it("a look-alike is never assigned: it blocks approval and is asked about, one question", () => {
    const r = understood(output([[f("present", "Raju Store"), [row("Maggi")]]]), context(["Raju General Store"]));
    expect(r.groups[0].retailerName.value).toBe("Raju Store"); // kept as read
    expect(r.understanding!.placements[0]).toMatchObject({ decision: "needs_choice", reason: "similar", candidates: ["Raju General Store"] });
    expect(validateReview(r).find((i) => i.code === "RETAILER_NOT_CONFIRMED")?.severity).toBe("blocking");
    const q = nextQuestion(r)!;
    expect(q.text).toContain("“Raju Store” the same store as “Raju General Store”");
    expect(q.options.map((o) => o.choice)).toEqual([{ kind: "known", name: "Raju General Store" }, { kind: "new" }]);
  });

  it("an answered look-alike counts as a new retailer only when the answer was \"a different store\" (Production E2E 2026-11-15)", () => {
    const r = understood(output([[f("present", "Raju Store"), [row("Maggi")]], [f("present", "Om Sai Traders"), [row("Colgate")]]]), context(["Raju General Store"]));
    expect(integrationCounts(r).newRetailers).toBe(1); // only Om Sai Traders before the answer
    const answer = (name: string) => {
      const groupId = r.groups[0].id;
      const named = { ...r, groups: r.groups.map((g) => (g.id === groupId ? { ...g, retailerName: { ...g.retailerName, status: "present" as const, value: name, raw: name } } : g)) };
      return settleUnderstanding(named, { op: "set_group_field", groupId, field: "retailerName", status: "present", value: name } as Parameters<typeof settleUnderstanding>[1]);
    };
    expect(integrationCounts(answer("Raju Store")).newRetailers).toBe(2); // "No, it's a different store"
    expect(integrationCounts(answer("Raju General Store")).newRetailers).toBe(1); // "Yes, Raju General Store"
  });

  it("an unclear or missing name asks, and offers the stores on record", () => {
    const r = understood(output([[f("unclear", null, "Ra?u St"), [row("Maggi")]]]), context(["Annapurna Stores"]));
    const q = nextQuestion(r)!;
    expect(q.text).toContain("couldn't read this retailer's name clearly");
    expect(q.askName).toBe(true);
    const missing = understood(output([[f("missing"), [row("Maggi")]]]), context([]));
    expect(nextQuestion(missing)!.text).toContain("doesn't name a retailer");
  });

  it("lines tied to no retailer are one question, offering the document's stores first", () => {
    const r = understood(output([[f("present", "Gupta Kirana"), [row("Maggi")]]], [row("Salt"), row("Tea")]), context(["Annapurna Stores"]));
    const q = nextQuestion(r)!;
    expect(q.target).toBeNull();
    expect(q.text).toContain("these 2 lines");
    expect(q.options.map((o) => o.label)).toEqual(["Gupta Kirana", "Annapurna Stores"]);
  });

  it("an unconfirmed retailer is on no retailer's record yet", () => {
    const review = understood(output([[f("present", "Raju Store"), [row("Maggi")]]]), context(["Raju General Store"]));
    const batch = { id: "b", status: "in_review", review, createdAt: "2026-11-02T00:00:00.000Z", document: { originalName: "b.png" } } as unknown as Batch;
    expect(summariseRetailers([], [batch])).toEqual([]);
  });
});

describe("new information and updates", () => {
  const rows = (o: ExtractionOutput, c: IntegrationContext) => {
    const r = understood(o, c);
    return r.rows.map((x) => r.understanding!.comparisons[x.id]);
  };
  it("compares only with that retailer's lines", () => {
    const c = context(["Raju General Store"], [line("raju general store", "Maggi", 4), line("raju general store", "Salt", 2), line("raju general store", "Colgate 100g", 3), line("gupta kirana", "Tea", 9)]);
    expect(rows(output([[f("present", "Raju General Store"), [row("Maggi", "4"), row("Salt", "6"), row("Colgat 100g"), row("Tea")]]]), c)).toEqual([
      { kind: "same", documentName: "old.png" },
      { kind: "differs", documentName: "old.png", quantity: { before: 2, after: 6 }, rate: null },
      { kind: "similar", name: "Colgate 100g" },
      { kind: "new" },
    ]);
  });
  it("a missing rate is not a change of rate", () => {
    const r = understood(output([[f("present", "Raju"), [row("Maggi", "4", null)]]]), context([]));
    expect(compareLine(r.rows[0], [line("raju", "Maggi")])).toEqual({ kind: "same", documentName: "old.png" });
  });
  it("a similar product stays as written, with a warning", () => {
    const c = context(["Raju"], [line("raju", "Colgate 100g")]);
    const r = understood(output([[f("present", "Raju"), [row("Colgat 100g")]]]), c);
    expect(r.rows[0].productName.value).toBe("Colgat 100g");
    expect(validateReview(r).find((i) => i.code === "SIMILAR_PRODUCT")?.severity).toBe("warning");
  });
  it("a new photo of the same paper is named; a partly equal document is not", () => {
    const c = context(["Raju"], [line("raju", "Maggi"), line("raju", "Salt")]);
    expect(understood(output([[f("present", "Raju"), [row("Maggi"), row("Salt")]]]), c).understanding!.duplicateOf).toEqual({ batchId: "old", documentName: "old.png" });
    expect(understood(output([[f("present", "Raju"), [row("Maggi")]]]), c).understanding!.duplicateOf).toBeNull();
  });
});

describe("what the assistant says", () => {
  it("says what the document has, and never claims pricing it does not have", () => {
    const priced = understood(output([[f("present", "Raju General Store"), [row("Maggi")]]]), context(["Raju General Store"]));
    expect(understoodMessage(priced)).toBe("I've analysed your document. This appears to be an order document for Raju General Store. I've identified the products, quantities and pricing information. I'll now organise this information in Raju General Store's dashboard.");
    expect(doneMessage(priced)).toBe("Done! I've organised the information from your document in Raju General Store's dashboard.");
    const unpriced = understood(output([[f("present", "Raju"), [row("Maggi", "4", null)]]]), context([]));
    expect(understoodMessage(unpriced)).not.toContain("pricing");
  });
  it("does not say Done or name a dashboard while the retailer is open", () => {
    const r = understood(output([[f("present", "Raju Store"), [row("Maggi")]]]), context(["Raju General Store"]));
    expect(understoodMessage(r)).toContain("not sure which retailer");
    expect(doneMessage(r)).not.toContain("Done");
    expect(doneMessage(r)).not.toContain("Raju Store's dashboard");
  });
  it("names several retailers and counts what was added", () => {
    const r = understood(output([[f("present", "A Stores"), [row("Maggi")]], [f("present", "Bharat Kirana"), [row("Salt"), row("Tea")]]]), context([]));
    expect(understoodMessage(r)).toContain("2 retailers: A Stores and Bharat Kirana");
    expect(integrationCounts(r)).toMatchObject({ added: 3, changed: 0, newRetailers: 2 });
  });
});

describe("stored readings", () => {
  it("a reading from before D-083 still parses and invents nothing", () => {
    const old = ExtractionOutputSchema.parse({ is_sales_document: true, retailer_groups: [], unassigned_rows: [], document_notes: [] });
    expect(old.document_type).toBeUndefined();
    expect(nextQuestion(toReviewState(old, id))).toBeNull();
  });
  it("store details are kept only when clearly legible", () => {
    const o = output([[f("present", "Raju"), [row("Maggi")]]]);
    o.retailer_groups[0].retailer_address = f("present", "12 MG Road");
    o.retailer_groups[0].retailer_phone = f("unclear", null, "98??");
    expect(toReviewState(o, id).groups[0].details).toEqual({ address: "12 MG Road", phone: null });
  });
});
