import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "../ports";
import { BatchService, FALLBACK_DELAY_MS, MAX_SECTION_AGENTS } from "../service";
import { DEFAULT_JOB_TIMINGS, MAX_STEPS_PER_RUN } from "./runner";

/**
 * D-132 (orchestration harness, M5): recovery and failure scenarios the earlier milestones did not cover — a server
 * restart (a new process over the same data), a crash part-way through the section checks, cancellation while they run,
 * very large documents, and Gemini 429 / timeouts at job level. Each ends either completed and saved once, or with a
 * stated failure a person can act on; never twice, never silently.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (p: string, q: string) => ({ product_name: f(p), quantity: f(q), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const sections = (n: number, lines = 1): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: Array.from({ length: n }, (_, i) => ({ retailer_name: f(`Store ${i + 1}`), delivery_date_or_instructions: none, rows: Array.from({ length: lines }, (_, j) => row(`Product ${j + 1}`, String(j + 1))) })),
  unassigned_rows: [],
  document_notes: [],
});
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };
const LEASE = DEFAULT_JOB_TIMINGS.leaseMs;

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "recovery-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

class HookedRepository extends JsonFileRepository {
  beforeGetJob: (() => Promise<void>) | null = null;
  override async getJob(id: string) {
    await this.beforeGetJob?.();
    return super.getJob(id);
  }
}
type Answer = ExtractionOutput | ExtractionError | (() => Promise<ExtractionOutput>);
/** A "process": its own repository object and service over the same data file (what a restart or another server is). */
function processOver(answers: Answer[], opts: { sectionChecks?: "fallback" | "all"; fallback?: Answer[] } = {}) {
  const repo = new HookedRepository(path.join(dir, "db.json"));
  const counts = { gemini: 0, fallback: 0 };
  const pick = async (list: Answer[], n: number) => {
    const a = list[Math.min(n, list.length) - 1];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a;
  };
  const extractor: Extractor = { provider: "test-gemini", model: "g-1", demo: false, extract: () => pick(answers, ++counts.gemini) };
  const fallbackDocumentReader = opts.fallback ? { ...readerFromExtractor({ provider: "test-ocr", model: "o-1", demo: false, extract: () => pick(opts.fallback!, ++counts.fallback) }), kind: "ocr" as const } : undefined;
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, random: () => 0, sleep: async () => {}, documentJobs: true, sectionChecks: opts.sectionChecks, fallbackDocumentReader });
  return { repo, service, s: service.forActor(ANITA), counts };
}
const understood = async (s: ReturnType<BatchService["forActor"]>, id: string) => ((await s.audit(id)) as { action: string }[]).filter((e) => e.action === "document_understood").length;

describe("server restart (D-132)", () => {
  it("the process dies mid-read; a new process over the same data finishes the job once, reading again only that step", async () => {
    const first = processOver([() => new Promise<ExtractionOutput>(() => {})]); // the first process never comes back
    const b = await first.s.upload({ bytes: PNG(1), originalName: "slip.png" });
    void (await first.s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(first.counts.gemini).toBe(1));
    advance(LEASE + 1_000);
    const restarted = processOver([sections(2)]); // fresh objects, nothing in memory from the first process
    expect(await restarted.service.dispatchJobs("scheduler")).toMatchObject({ outcome: "ok" });
    const view = await restarted.s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups).toHaveLength(2);
    expect(await understood(restarted.s, b.id)).toBe(1);
    const [job] = await restarted.s.jobs(b.id);
    expect(job.steps.map((x) => [x.step, x.attempt])).toEqual([["read_document", 2], ["save_reading", 1]]);
  });
});

describe("partial completion of the section graph (D-132)", () => {
  it("a worker dies after some section checks finished: the rest run, finished ones are not run again, one consolidation, one save", async () => {
    const p = processOver([sections(3)], { sectionChecks: "all" });
    const b = await p.s.upload({ bytes: PNG(2), originalName: "slip.png" });
    // Let the read and three section checks finish, then the worker hangs on everything else (it died).
    let allowed = 4;
    p.repo.beforeGetJob = async () => {
      if (allowed-- <= 0) await new Promise<never>(() => {});
    };
    void (await p.s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect((await p.s.jobs(b.id))[0].steps.filter((x) => x.status === "succeeded").length).toBeGreaterThanOrEqual(3));
    const before = (await p.s.jobs(b.id))[0].steps.filter((x) => x.status === "succeeded").map((x) => x.stepKey + x.step);
    advance(LEASE + 1_000);
    const next = processOver([sections(3)], { sectionChecks: "all" });
    for (let i = 0; i < 3 && (await next.s.view(b.id)).batch.status === "extracting"; i++) await next.service.dispatchJobs("scheduler");
    expect((await next.s.view(b.id)).batch.status).toBe("in_review");
    const [job] = await next.s.jobs(b.id);
    for (const done of before) expect(job.steps.find((x) => x.stepKey + x.step === done)).toMatchObject({ attempt: 1 }); // not run again
    expect(job.steps.filter((x) => x.step === "consolidate")).toHaveLength(1);
    expect(job.steps.filter((x) => x.step === "save_reading")).toHaveLength(1);
    expect(p.counts.gemini + next.counts.gemini).toBe(1); // the paid read was never repeated
    expect(await understood(next.s, b.id)).toBe(1);
  });

  it("the document is cancelled while its section checks run: the job ends cancelled, nothing is saved", async () => {
    const p = processOver([sections(3)], { sectionChecks: "all" });
    const b = await p.s.upload({ bytes: PNG(3), originalName: "slip.png" });
    let allowed = 2;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    p.repo.beforeGetJob = async () => {
      if (allowed-- <= 0) await held;
    };
    const done = (await p.s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect((await p.s.jobs(b.id))[0].steps.length).toBeGreaterThan(2));
    p.repo.beforeGetJob = null;
    await p.s.cancel(b.id);
    release();
    await done;
    advance(LEASE + 1_000);
    await p.service.dispatchJobs("scheduler");
    expect((await p.s.view(b.id)).batch.status).toBe("cancelled");
    expect((await p.s.jobs(b.id))[0].status).toBe("cancelled");
    expect(await understood(p.s, b.id)).toBe(0);
  });
});

describe("very large documents (D-132)", () => {
  it("100 retailers and 500 lines: read and saved once; above the section limit the checks are skipped, not the reading", async () => {
    const p = processOver([sections(100, 5)], { sectionChecks: "all" });
    const b = await p.s.upload({ bytes: PNG(4), originalName: "big.png" });
    await (await p.s.startReading(b.id, { allowPaid: true })).finish();
    const view = await p.s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups).toHaveLength(100);
    expect(view.batch.review!.rows).toHaveLength(500);
    const [job] = await p.s.jobs(b.id);
    expect(100).toBeGreaterThan(MAX_SECTION_AGENTS);
    expect(job.steps.map((x) => x.step)).toEqual(["read_document", "consolidate", "save_reading"]); // no 200 check steps
    // Each retailer's lines stay its own: 5 per section, none unassigned.
    for (const g of view.batch.review!.groups) expect(view.batch.review!.rows.filter((r) => r.groupId === g.id)).toHaveLength(5);
    expect(await understood(p.s, b.id)).toBe(1);
  });

  it("20 retailers (the limit): every section is checked, side by side, then one save", async () => {
    const p = processOver([sections(MAX_SECTION_AGENTS)], { sectionChecks: "all" });
    const b = await p.s.upload({ bytes: PNG(5), originalName: "twenty.png" });
    await (await p.s.startReading(b.id, { allowPaid: true })).finish();
    const [job] = await p.s.jobs(b.id);
    expect(job.steps.length).toBeLessThanOrEqual(MAX_STEPS_PER_RUN); // the whole graph fits in the run that read it
    expect(job.steps.filter((x) => x.step === "identify_retailer")).toHaveLength(MAX_SECTION_AGENTS);
    expect(job.steps.filter((x) => x.step === "recognise_products")).toHaveLength(MAX_SECTION_AGENTS);
    expect((await p.s.view(b.id)).batch.status).toBe("in_review");
  });
});

describe("Gemini failures at job level (D-132)", () => {
  const fail = (c: ExtractionFailureCategory) => new ExtractionError(`fake ${c}`, c);
  it.each(["rate_limited", "provider_timeout", "provider_overloaded_timeout", "network"] as const)("%s: one delayed retry, then the fallback; never a loop", async (category) => {
    const p = processOver([fail(category), fail(category)], { fallback: [sections(1)] });
    const b = await p.s.upload({ bytes: PNG(6), originalName: "slip.png" });
    await (await p.s.startReading(b.id, { allowPaid: true })).finish();
    for (let i = 0; i < 5 && (await p.s.view(b.id)).batch.status === "extracting"; i++) {
      advance(FALLBACK_DELAY_MS);
      await p.service.dispatchJobs("scheduler");
    }
    expect((await p.s.view(b.id)).batch.status).toBe("in_review");
    expect(p.counts).toEqual({ gemini: 2, fallback: 1 });
    expect((await p.s.jobs(b.id))[0].path).toBe("fallback");
  });

  it("without a fallback reader the same failures are saved as the reading's failure at once (no retries behind anyone's back)", async () => {
    const p = processOver([fail("rate_limited")]);
    const b = await p.s.upload({ bytes: PNG(7), originalName: "slip.png" });
    await (await p.s.startReading(b.id, { allowPaid: true })).finish();
    const view = await p.s.view(b.id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.canRetryExtraction).toBe(true);
    expect(p.counts.gemini).toBe(1);
  });
});
