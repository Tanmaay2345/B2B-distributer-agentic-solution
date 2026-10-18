import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SyntheticExtractor } from "@/server/extractors/synthetic";
import { ExtractionError } from "@/server/ports";
import { scoreExtraction } from "./score";
import { expectedOutput, imagePath, loadCases } from "./synthetic";

const cases = loadCases();

describe("synthetic document set", () => {
  it("has a rendered image for every case", () => {
    expect(cases.length).toBeGreaterThanOrEqual(5);
    for (const c of cases) expect(readFileSync(imagePath(c)).length).toBeGreaterThan(10_000);
  });

  it("covers the first use case's hard situations", () => {
    const ids = cases.map((c) => c.id);
    expect(cases.some((c) => c.retailers.length >= 3)).toBe(true); // multi-store grouping
    expect(cases.some((c) => c.unassigned.length > 0)).toBe(true); // ambiguous retailer
    expect(JSON.stringify(cases)).toContain('"unclear"'); // illegible value
    expect(ids).toContain("s05-hindi-mixed"); // Devanagari
  });

  it("the synthetic provider returns each slip's answer key and refuses unknown files", async () => {
    const extractor = new SyntheticExtractor();
    for (const c of cases) {
      const out = await extractor.extract({ bytes: new Uint8Array(readFileSync(imagePath(c))), mimeType: "image/png" });
      expect(out).toEqual(expectedOutput(c));
    }
    await expect(extractor.extract({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" })).rejects.toBeInstanceOf(ExtractionError);
  });
});

describe("accuracy scorer", () => {
  const multi = cases.find((c) => c.id === "s02-three-stores")!;

  it("scores a perfect transcription as fully correct", () => {
    for (const c of cases) {
      const s = scoreExtraction(expectedOutput(c), expectedOutput(c));
      expect(s.mismatches).toEqual([]);
      expect(s.rows.correctlyGrouped).toBe(s.rows.expected);
      expect(s.retailers.matched).toBe(s.retailers.expected);
    }
  });

  it("treats equivalent spellings as equal (units, Devanagari digits, case)", () => {
    const hindi = cases.find((c) => c.id === "s05-hindi-mixed")!;
    const actual = expectedOutput(hindi);
    actual.retailer_groups[0].rows[1].quantity = { status: "present", value: "2", raw: "2" }; // २ → 2
    actual.retailer_groups[0].rows[1].unit = { status: "present", value: "Case", raw: "Case" }; // cs → case
    expect(scoreExtraction(actual, expectedOutput(hindi)).mismatches).toEqual([]);
  });

  it("detects a product placed under the wrong store, a misread quantity and a merged store", () => {
    const actual = expectedOutput(multi);
    const moved = actual.retailer_groups[1].rows.pop()!; // Hide & Seek → Annapurna (wrong store)
    actual.retailer_groups[0].rows.push(moved);
    actual.retailer_groups[0].rows[0].quantity = { status: "present", value: "7", raw: "7" }; // 4 misread as 7
    const s = scoreExtraction(actual, expectedOutput(multi));
    expect(s.rows.wrongStore).toBe(1);
    expect(s.fields.quantity.correct).toBe(s.fields.quantity.total - 1);

    const merged = expectedOutput(multi);
    merged.retailer_groups[0].rows.push(...merged.retailer_groups[2].rows);
    merged.retailer_groups.splice(2, 1);
    const m = scoreExtraction(merged, expectedOutput(multi));
    expect(m.retailers.matched).toBe(2);
    expect(m.mismatches.map((x) => x.kind)).toContain("missing_retailer");
  });

  it("counts guessing a store for an unassignable row as an error", () => {
    const amb = cases.find((c) => c.id === "s03-ambiguous-row")!;
    const actual = expectedOutput(amb);
    actual.retailer_groups[1].rows.push(actual.unassigned_rows.pop()!);
    const s = scoreExtraction(actual, expectedOutput(amb));
    expect(s.rows.wrongStore).toBe(1);
  });
});
