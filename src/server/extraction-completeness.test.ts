import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { scoreExtraction } from "@/eval/score";
import { expectedOutput, loadCases } from "@/eval/synthetic";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import { BatchService } from "./service";

/**
 * Reading a slip (any provider, e.g. Gemini): every retailer becomes its own table with its own lines, and an
 * incomplete reading is flagged and cannot be approved — never silently accepted. Uses the synthetic s02 answer key
 * (three retailers) as the provider's answer; no network.
 */
const S02 = expectedOutput(loadCases().find((c) => c.id === "s02-three-stores")!);
const A = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4]);
let dir: string;
const service = (out: ExtractionOutput) => new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: new FixtureExtractor(out) });
const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "completeness-"));
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("a complete reading", () => {
  it("puts each retailer's lines in its own table, matching the answer key exactly", async () => {
    const s = service(S02).forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "s02.png" })).id);
    const review = b.review!;
    expect(review.groups.map((g) => g.retailerName.value)).toEqual(S02.retailer_groups.map((g) => g.retailer_name.value));
    for (const [i, g] of review.groups.entries()) {
      expect(review.rows.filter((r) => r.groupId === g.id).map((r) => r.productName.value)).toEqual(S02.retailer_groups[i].rows.map((r) => r.product_name.value));
    }
    const score = scoreExtraction(S02, S02);
    expect(score.mismatches).toEqual([]);
    expect(score.rows.matched).toBe(score.rows.expected);
  });
});

describe("an incomplete reading", () => {
  const incomplete: ExtractionOutput = structuredClone(S02);
  incomplete.retailer_groups[1].rows.pop(); // a line the provider dropped
  incomplete.retailer_groups[0].rows[0].quantity = { status: "missing", value: null, raw: null }; // a quantity it left out

  it("is reported by the scorer, flagged on the document, and cannot be approved", async () => {
    const score = scoreExtraction(incomplete, S02);
    expect(score.mismatches.some((m) => m.kind === "missing_row")).toBe(true);
    const s = service(incomplete).forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "s02.png" })).id);
    const view = await s.view(b.id);
    expect(view.issues.some((i) => i.code === "QUANTITY_MISSING" && i.severity === "blocking")).toBe(true);
    expect(view.proposed?.canConfirm).toBe(false);
    expect(await code(s.confirm(b.id, b.revision))).not.toBe("OK");
    expect((await s.view(b.id)).batch.status).toBe("in_review");
  });
});
