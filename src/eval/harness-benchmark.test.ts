import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "@/server/ports";
import { BatchService } from "@/server/service";
import { countingExtractor, keyedExtractor, renderHarnessBenchmark, runHarnessBenchmark, type Fault, type HarnessDoc } from "./harness-benchmark";
import { LONG_SET, longCase, longCases, paidRunCeiling, writeLongSet } from "./long-cases";
import { expectedOutput, loadCases } from "./synthetic";

/**
 * D-136 (orchestration harness, M8): the offline harness benchmark. Every document goes through upload → reading job →
 * scheduler → saved review state and is scored against its answer key. The reader is a keyed fake, so these numbers
 * measure the HARNESS (duplicates, recovery, stuck jobs, retailer separation), not any provider's accuracy.
 */
let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "harness-bench-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

// A PNG signature and a 1×1 header (what the size checks read), then the id: distinct files, no image library needed.
const IHDR = [0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0];
const bytesOf = (id: string) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...IHDR, ...new TextEncoder().encode(id)]);
const doc = (c: ReturnType<typeof longCase>, orgId?: string, suffix = ""): HarnessDoc => ({ id: c.id + suffix, bytes: bytesOf(c.id + suffix + (orgId ?? "")), originalName: `${c.id}.png`, expected: expectedOutput(c), orgId });
const make = (category: Fault) => new ExtractionError(`injected ${category}`, category);

function bench(docs: HarnessDoc[], faults: Record<string, Fault[]> = {}, opts: { fallback?: boolean } = {}) {
  const reader = countingExtractor(keyedExtractor(docs, faults, make) as Extractor);
  // With a fallback reader configured the job also has its delayed Gemini retry (D-121); without one it has neither.
  const fallbackDocumentReader = opts.fallback ? { ...readerFromExtractor({ ...keyedExtractor(docs, {}, make), provider: "bench-ocr" }), kind: "ocr" as const } : undefined;
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: reader, now: () => clock, random: () => 0, sleep: async () => {}, documentJobs: true, sectionChecks: "all", fallbackDocumentReader });
  return (o: { inlineFinish?: boolean } = {}) =>
    runHarnessBenchmark({ service, docs, reads: reader.readsOf, expectedReads: (d) => 1 + (faults[d.id]?.length ?? 0), afterTick: () => void (clock = new Date(clock.getTime() + 61_000)), inlineFinish: o.inlineFinish });
}

describe("long synthetic slips (D-136)", () => {
  it("are deterministic, fictional, and spread their lines over the stated retailers", () => {
    expect(longCases()).toEqual(longCases());
    for (const [lines, stores] of LONG_SET) {
      const c = longCase(lines, stores);
      expect(c.retailers).toHaveLength(stores);
      expect(c.retailers.reduce((n, r) => n + r.rows.length, 0)).toBe(lines);
      expect(Math.max(...c.retailers.map((r) => r.rows.length)) - Math.min(...c.retailers.map((r) => r.rows.length))).toBeLessThanOrEqual(1);
    }
    expect(() => longCase(3, 5)).toThrow();
  });

  it("the set file the renderer and eval script read is written from the generator", async () => {
    const file = writeLongSet(path.join(dir, "synthetic-long"));
    expect(JSON.parse(await readFile(file, "utf8")).cases).toEqual(longCases());
  });
});

describe("the cost ceiling of a paid run, before it starts (D-136)", () => {
  it("every request billed for its input and the full output limit; unknown models are refused, not guessed", () => {
    // 3 long slips, at most 3 requests each, 6,000 input + 16,000 output tokens at $0.75 / $3.75 per million.
    expect(paidRunCeiling({ model: "gemini-3.6-flash", documents: 3, requestsPerReading: 3, inputTokens: 6_000, maxOutputTokens: 16_000 })).toEqual({ perRequestUsd: 0.0645, expectedUsd: 0.1935, ceilingUsd: 0.5805 });
    expect(paidRunCeiling({ model: "some-unlisted-model", documents: 1, requestsPerReading: 1, inputTokens: 1, maxOutputTokens: 1 })).toBeNull();
    expect(paidRunCeiling({ model: null, documents: 1, requestsPerReading: 1, inputTokens: 1, maxOutputTokens: 1 })).toBeNull();
  });
});

// Whole documents through the whole harness: seconds, not milliseconds, when the full suite runs alongside.
describe("offline harness benchmark (D-136)", { timeout: 30_000 }, () => {
  it("every synthetic and long slip, all at once: all saved exactly once, every line under its own retailer", async () => {
    const docs = [...loadCases().map((c) => doc(c)), ...longCases().map((c) => doc(c))];
    const b = await bench(docs)();
    expect(b).toMatchObject({ documents: docs.length, ended: docs.length, stuck: [], inReview: docs.length, failed: 0 });
    expect(b.accuracy.associationAccuracy.value).toBe(1);
    expect(b.accuracy.linesUnderWrongRetailer).toBe(0);
    expect(b.results.every((r) => r.savedUnderWrongRetailer === 0 && r.saves === 1 && r.reads === 1)).toBe(true);
    expect(b.accuracy.failureRate.value).toBe(0);
    expect(b.duplicates).toEqual({ extraSaves: 0, documentsSavedTwice: [], extraReadsBeyondFaults: 0 });
    // A 120-line slip is saved whole: lines are not lost between the reading and the review state.
    const l120 = b.results.find((r) => r.id === "l120-6-stores")!;
    expect(l120.report!.lines).toMatchObject({ expected: 120, found: 120, matched: 120, wrongStore: 0 });
    expect(renderHarnessBenchmark(b, "offline")).toMatch(/OFFLINE: keyed fake reader/);
  });

  const faultSet = () => {
    const cases = longCases().map((c) => doc(c));
    const extra = loadCases().slice(0, 3).map((c) => doc(c));
    const faults: Record<string, Fault[]> = { [cases[0].id]: ["provider_unavailable"], [cases[1].id]: ["rate_limited"], [cases[2].id]: ["provider_timeout"], [extra[0].id]: ["malformed_output"] };
    return { cases, extra, docs: [...cases, ...extra], faults };
  };

  it("injected faults, a fallback reader configured: each temporary failure goes to the fallback at once (D-137), Gemini is not asked again; a malformed answer fails once", async () => {
    const { cases, extra, docs, faults } = faultSet();
    const b = await bench(docs, faults, { fallback: true })();
    expect(b.stuck).toEqual([]);
    expect(b.failed).toBe(1);
    expect(b.results.find((r) => r.id === extra[0].id)).toMatchObject({ status: "extraction_failed", reads: 1, saves: 0 });
    for (const c of cases) expect(b.results.find((r) => r.id === c.id)).toMatchObject({ status: "in_review", reads: 1, saves: 1, savedUnderWrongRetailer: 0 });
    expect(b.duplicates).toEqual({ extraSaves: 0, documentsSavedTwice: [], extraReadsBeyondFaults: 0 });
    expect(b.accuracy.associationAccuracy.value).toBe(1);
    expect(b.metrics.jobs.fallbackPath).toBe(3);
  });

  it("injected faults, NO fallback reader (Cloud Vision off): there is no delayed retry either — each temporary failure that outlasts the reader's own retries ends that reading, once, stated", async () => {
    const { cases, docs, faults } = faultSet();
    const b = await bench(docs, faults)();
    expect(b.stuck).toEqual([]);
    expect(b.failed).toBe(4);
    for (const c of cases) expect(b.results.find((r) => r.id === c.id)).toMatchObject({ status: "extraction_failed", reads: 1, saves: 0 });
    expect(b.metrics.reads.byCategory).toEqual({ provider_unavailable: 1, rate_limited: 1, provider_timeout: 1, malformed_output: 1 });
    expect(b.duplicates.extraSaves).toBe(0);
    // "Extra reads beyond faults" is negative-clamped: the documents were read once, fewer than their faults allowed for.
    expect(b.duplicates.extraReadsBeyondFaults).toBe(0);
  });

  it("a paid provider is refused unless the run says paid: true", async () => {
    const docs = [doc(longCase(4, 2))];
    const gemini: Extractor = { provider: "gemini", model: "gemini-3.6-flash", demo: false, extract: async () => { throw new Error("must not be called"); } };
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: gemini, now: () => clock, documentJobs: true });
    await expect(runHarnessBenchmark({ service, docs, reads: () => 0 })).rejects.toThrow(/refuses to send documents to "gemini"/);
  });

  it("two distributors, twelve documents at the same moment, only the scheduler driving: none lost, none mixed", async () => {
    const base = loadCases().slice(0, 6);
    const docs = [...base.map((c) => doc(c, "org-bench-a", "-a")), ...base.map((c) => doc(c, "org-bench-b", "-b"))];
    const b = await bench(docs)({ inlineFinish: false });
    expect(b).toMatchObject({ ended: 12, inReview: 12, stuck: [] });
    expect(b.duplicates.extraSaves).toBe(0);
    expect(b.accuracy.associationAccuracy.value).toBe(1);
    expect(b.ticks).toBeGreaterThan(1); // the reading limits spread them over several ticks
  });
});
