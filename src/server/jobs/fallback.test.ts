import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type DocumentReader, type Extractor } from "../ports";
import { BatchService, FALLBACK_DELAY_MS } from "../service";
import { JOB_POLICY_VERSION, newStep, type DocumentJob } from "@/domain/jobs";
import { DEFAULT_JOB_TIMINGS } from "./runner";

/**
 * D-121, Phase 5 P5.2: Gemini stays the reader; the fallback path is taken only after Gemini ended with a failure that
 * allows it (FAILURE_POLICY), and for a temporary failure only after one delayed Gemini retry. A used-up quota goes to
 * the fallback at once. The switch happens once, the document is saved once, and with no fallback configured nothing
 * changes. The fallback reader here is a fake (the OCR reader is P5.3).
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string) => ({ product_name: f(product), quantity: f(qty), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const slip = (note: string): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi Masala 70g", "40")] }],
  unassigned_rows: [],
  document_notes: [note],
});
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const fail = (category: ExtractionFailureCategory) => new ExtractionError(`fake ${category}`, category);

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fallback-"));
  clock = new Date("2026-11-13T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

type Answer = ExtractionOutput | ExtractionError | (() => ExtractionOutput);
function setup(gemini: Answer[], fallback: Answer[] | null) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const calls = { gemini: 0, fallback: 0 };
  const answer = (list: Answer[], n: number) => {
    const a = list[Math.min(n, list.length) - 1];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a;
  };
  const extractor: Extractor = { provider: "test-gemini", model: "g-1", demo: false, extract: async () => answer(gemini, ++calls.gemini) };
  const fallbackDocumentReader: DocumentReader | undefined = fallback
    ? { ...readerFromExtractor({ provider: "test-ocr", model: "ocr-1", demo: false, extract: async () => answer(fallback, ++calls.fallback) }), kind: "ocr" }
    : undefined;
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, fallbackDocumentReader });
  return { repo, s: service.forActor(ANITA), calls };
}
async function read(s: ReturnType<typeof setup>["s"]) {
  const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
  await (await s.startReading(b.id, { allowPaid: true })).finish();
  return b.id;
}
const understood = async (s: ReturnType<typeof setup>["s"], id: string) => ((await s.audit(id)) as { action: string }[]).filter((e) => e.action === "document_understood").length;
/** The section agents of a one-section slip (D-123). */
const AGENTS = ["identify_retailer:s0=succeeded", "recognise_products:s0=succeeded"];
const stepsOf = async (s: ReturnType<typeof setup>["s"], id: string) => (await s.jobs(id))[0].steps.map((x) => `${x.step}${x.stepKey ? `:${x.stepKey}` : ""}=${x.status}`);

describe("no fallback configured: unchanged (D-121)", () => {
  it("a 503 is saved as a failure exactly as before: one read, one save, no delayed retry", async () => {
    const { s, calls } = setup([fail("provider_unavailable")], null);
    const id = await read(s);
    expect((await s.view(id)).batch.status).toBe("extraction_failed");
    expect(await stepsOf(s, id)).toEqual(["read_document=succeeded", "save_reading=succeeded"]);
    expect((await s.jobs(id))[0].path).toBe("primary");
    expect(calls.gemini).toBe(1);
  });

  it("a successful Gemini read never touches the fallback", async () => {
    const { s, calls } = setup([slip("gemini")], [slip("ocr")]);
    const id = await read(s);
    expect((await s.view(id)).batch.review!.documentNotes).toEqual(["gemini"]);
    expect(calls).toEqual({ gemini: 1, fallback: 0 });
    expect((await s.jobs(id))[0].path).toBe("primary");
  });
});

describe("a temporary Gemini failure: one delayed Gemini retry first (D-121)", () => {
  it("the delayed retry waits its time, and when Gemini answers the fallback is never used", async () => {
    const { s, calls } = setup([fail("provider_unavailable"), slip("gemini later")], [slip("ocr")]);
    const id = await read(s);
    expect((await s.view(id)).batch.status).toBe("extracting"); // still being read, not a failure
    expect(await stepsOf(s, id)).toEqual(["read_document=succeeded", "read_document:delayed=pending"]);
    const delayed = (await s.jobs(id))[0].steps[1];
    expect(Date.parse(delayed.nextRunAt!) - clock.getTime()).toBe(FALLBACK_DELAY_MS);
    expect(await s.recoverJobs(id)).toBe(0); // not due yet: nothing runs early
    advance(FALLBACK_DELAY_MS);
    expect(await s.recoverJobs(id)).toBe(2); // the delayed read, then its save
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.documentNotes).toEqual(["gemini later"]);
    expect(view.batch.extraction!.fallbackFrom).toBeUndefined();
    expect(calls).toEqual({ gemini: 2, fallback: 0 });
    expect((await s.jobs(id))[0].path).toBe("primary");
    expect(await understood(s, id)).toBe(1);
  });

  it("when the delayed retry fails too, the job switches once to the fallback path and saves its reading once", async () => {
    const { s, calls } = setup([fail("provider_overloaded_timeout"), fail("provider_timeout")], [slip("ocr")]);
    const id = await read(s);
    advance(FALLBACK_DELAY_MS);
    expect(await s.recoverJobs(id)).toBe(6); // delayed read, fallback read, the section's two agents, consolidation, save
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.documentNotes).toEqual(["ocr"]);
    expect(view.batch.extraction).toMatchObject({ provider: "test-ocr", fallbackFrom: { provider: "test-gemini", model: "g-1", category: "provider_timeout" } });
    const [job] = await s.jobs(id);
    expect(job.path).toBe("fallback");
    expect(await stepsOf(s, id)).toEqual(["read_document=succeeded", "read_document:delayed=succeeded", "fallback_read=succeeded", ...AGENTS, "consolidate=succeeded", "save_reading=succeeded"]);
    expect(calls).toEqual({ gemini: 2, fallback: 1 });
    expect(await understood(s, id)).toBe(1);
    expect(await s.recoverJobs(id)).toBe(0); // nothing left: no second save, no second read
  });
});

describe("a long wait is not a stuck reading (D-121)", () => {
  it("2 min of failed tries, the 4-min wait, then 2 min more: never offered as \"Retry extraction\" while the job is working", async () => {
    const slow = (a: Answer) => () => {
      advance(2 * 60 * 1000); // a read that used its full time
      if (a instanceof Error) throw a;
      return a as ExtractionOutput;
    };
    const { s } = setup([slow(fail("provider_unavailable")), slow(fail("provider_timeout"))], [slip("ocr")]);
    const id = await read(s);
    advance(FALLBACK_DELAY_MS);
    expect((await s.view(id)).canRetryExtraction).toBe(false); // 6 min since the start, 4 since the reading last moved on
    expect(await s.recoverJobs(id)).toBe(6);
    expect((await s.view(id)).batch.status).toBe("in_review");
  });
});

describe("other Gemini failures (D-121)", () => {
  it("a used-up quota goes to the fallback at once (no delayed retry)", async () => {
    const { s, calls } = setup([fail("quota_exhausted")], [slip("ocr")]);
    const id = await read(s);
    expect((await s.view(id)).batch.status).toBe("in_review");
    expect(await stepsOf(s, id)).toEqual(["read_document=succeeded", "fallback_read=succeeded", ...AGENTS, "consolidate=succeeded", "save_reading=succeeded"]);
    expect(calls).toEqual({ gemini: 1, fallback: 1 });
    expect((await s.view(id)).batch.extraction!.fallbackFrom).toMatchObject({ category: "quota_exhausted" });
  });

  it.each(["malformed_output", "not_a_sales_document", "credentials", "document_too_large"] as const)("%s does not allow a fallback: the failure is saved as before", async (category) => {
    const { s, calls } = setup([fail(category)], [slip("ocr")]);
    const id = await read(s);
    expect((await s.view(id)).batch.status).toBe("extraction_failed");
    expect(await stepsOf(s, id)).toEqual(["read_document=succeeded", "save_reading=succeeded"]);
    expect(calls).toEqual({ gemini: 1, fallback: 0 });
    expect((await s.jobs(id))[0].path).toBe("primary");
  });

  it("a fallback that fails too is saved as the reading's failure, once, with no further reads", async () => {
    const { s, calls } = setup([fail("quota_exhausted")], [fail("provider_unavailable")]);
    const id = await read(s);
    const view = await s.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.canRetryExtraction).toBe(true);
    expect(await stepsOf(s, id)).toEqual(["read_document=succeeded", "fallback_read=succeeded", "save_reading=succeeded"]);
    expect(calls).toEqual({ gemini: 1, fallback: 1 });
    expect(view.batch.extraction).toMatchObject({ provider: "test-ocr", model: "ocr-1" }); // named after the reader that failed last
    advance(60 * 60 * 1000);
    expect(await s.recoverJobs(id)).toBe(0);
  });
});

describe("the step graph on the local repository (D-121)", () => {
  it("fan-out steps are claimed side by side; a step waits for every step it depends on; a duplicate step is refused", async () => {
    const { repo, s } = setup([slip("x")], null);
    const LEASE = DEFAULT_JOB_TIMINGS.leaseMs;
    const batch = await s.upload({ bytes: PNG, originalName: "slip.png" });
    const job: DocumentJob = { id: "job-1", orgId: ANITA.orgId, batchId: batch.id, status: "queued", failureCategory: null, batchClaimId: "c-1", createdBy: ANITA.userId, runnerScope: "default", path: "primary", createdAt: clock.toISOString(), updatedAt: clock.toISOString(), quotaContext: { demo: false, userId: ANITA.userId, clientKey: "user:anita", networkKey: null }, policyVersion: JOB_POLICY_VERSION };
    expect(await repo.createJob(job, newStep(job.id, ANITA.orgId, "read_document", 1, "st-read", clock))).toEqual({ ok: true });
    const read = (await repo.claimStep({ batchId: batch.id }, "k1", clock, LEASE))!;
    const identify = newStep(job.id, ANITA.orgId, "identify_retailer", 2, "st-id", clock, {}, { stepKey: "g1" });
    const recognise = newStep(job.id, ANITA.orgId, "recognise_products", 2, "st-pr", clock, {}, { stepKey: "g1" });
    const consolidate = newStep(job.id, ANITA.orgId, "consolidate", 3, "st-co", clock, {}, { dependsOn: ["st-id", "st-pr"] });
    expect(await repo.completeStep(read.step.id, "k1", { status: "succeeded", output: {}, outputSchema: "x", next: [identify, recognise, consolidate], job: { path: "fallback" } }, clock)).toBe(true);
    const first = (await repo.claimStep({ batchId: batch.id }, "k2", clock, LEASE))!;
    const second = (await repo.claimStep({ batchId: batch.id }, "k3", clock, LEASE))!;
    expect(new Set([first.step.id, second.step.id])).toEqual(new Set(["st-id", "st-pr"]));
    expect(await repo.claimStep({ batchId: batch.id }, "k4", clock, LEASE)).toBeNull();
    expect(await repo.completeStep(first.step.id, "k2", { status: "succeeded", output: {}, outputSchema: "x" }, clock)).toBe(true);
    expect(await repo.claimStep({ batchId: batch.id }, "k5", clock, LEASE)).toBeNull();
    // A second identify step for the same section cannot be added.
    const dup = newStep(job.id, ANITA.orgId, "identify_retailer", 4, "st-dup", clock, {}, { stepKey: "g1" });
    await expect(repo.completeStep(second.step.id, "k3", { status: "succeeded", output: {}, outputSchema: "x", next: dup }, clock)).rejects.toThrow(/one instance of a step per key/); // nothing written
    expect(await repo.completeStep(second.step.id, "k3", { status: "succeeded", output: {}, outputSchema: "x" }, clock)).toBe(true);
    const last = (await repo.claimStep({ batchId: batch.id }, "k6", clock, LEASE))!;
    expect(last.step.id).toBe("st-co");
    expect(last.job.path).toBe("fallback");
  });
});
