import { describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { computeBenchmark, renderBenchmark, type BenchmarkCase } from "./benchmark";
import { fieldLevelReport } from "./report";

/** D-119: the headline metrics are counted from what a run recorded, nothing else. */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (p: string, q: string) => ({ product_name: f(p), quantity: f(q), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const KEY: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi", "40"), row("Parle-G", "24")] },
    { retailer_name: f("Patel Kirana"), delivery_date_or_instructions: none, rows: [row("Tata Salt", "10")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const moved = structuredClone(KEY);
moved.retailer_groups[1].rows.push(moved.retailer_groups[0].rows.pop()!); // Parle-G under the wrong retailer
const usage = { inputTokens: 1000, outputTokens: 1000, thoughtTokens: 1000, totalTokens: 3000 };

const results: BenchmarkCase[] = [
  { id: "perfect-first-try", report: fieldLevelReport(KEY, KEY), seconds: 10, attempts: [{ outcome: "answered" }], usage },
  { id: "recovered", report: fieldLevelReport(moved, KEY), seconds: 30, attempts: [{ outcome: "error" }, { outcome: "answered" }], usage },
  { id: "failed", error: "Gemini is temporarily unavailable (503).", seconds: 20, attempts: [{ outcome: "error" }, { outcome: "error" }, { outcome: "error" }], usage: null },
];

describe("reliability benchmark metrics (D-119)", () => {
  it("counts accuracy, association, first-attempt success, recovery, failures, latency and cost", () => {
    const b = computeBenchmark(results, "gemini-3.5-flash");
    expect(b).toMatchObject({ cases: 3, answered: 2, linesUnderWrongRetailer: 1 });
    expect(b.retailerAccuracy).toMatchObject({ numerator: 4, denominator: 4 });
    expect(b.associationAccuracy).toMatchObject({ numerator: 5, denominator: 6 }); // 1 of 6 expected lines under another retailer
    expect(b.firstAttemptSuccess).toMatchObject({ numerator: 1, denominator: 3 });
    expect(b.recoverySuccess).toMatchObject({ numerator: 1, denominator: 2 }); // 2 first requests failed; 1 recovered
    expect(b.failureRate).toMatchObject({ numerator: 1, denominator: 3 });
    expect(b.latencySeconds).toEqual({ mean: 20, median: 20, max: 30 });
    // 2 × (1,000 input at $0.75/M + 2,000 billed output incl. thinking at $3.75/M), priced as the model that answers the alias.
    expect(b.costUsd.total).toBeCloseTo(2 * (1000 * 0.75 + 2000 * 3.75) / 1e6, 6);
    expect(b.costUsd.pricedAs).toBe("gemini-3.6-flash");
  });

  it("an unknown model's cost is unknown, never guessed; an offline run says it measures the harness only", () => {
    const b = computeBenchmark(results, "some-unlisted-model");
    expect(b.costUsd.total).toBeNull();
    const md = renderBenchmark(b, "offline");
    expect(md).toContain("OFFLINE run: no AI read the documents");
    expect(md).toContain("unknown (no listed price)");
  });

  it("an offline reader with no tokens costs nothing", () => {
    expect(computeBenchmark([{ id: "x", report: fieldLevelReport(KEY, KEY), seconds: 0 }], "synthetic").costUsd.total).toBe(0);
  });
});
