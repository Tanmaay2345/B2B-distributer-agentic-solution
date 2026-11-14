import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JOB_POLICY_VERSION, JOB_STEPS, STEP_MAX_ATTEMPTS, newStep, type DocumentJob } from "@/domain/jobs";
import { WORKERS, checkInput, checkOutput } from "@/domain/workers";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { GEMINI_TIMEOUT_MS } from "../extractors/gemini";
import { CLOUD_VISION_MAX_ATTEMPTS, CLOUD_VISION_TIMEOUT_MS } from "../ocr/cloud-vision";
import type { Extractor } from "../ports";
import { BatchService } from "../service";
import { DEFAULT_JOB_TIMINGS, JobRunner } from "./runner";

/**
 * D-130 (orchestration harness, M3): every job step has a worker contract — input, outputs, tools, time limit, retry
 * policy, completion — and the runner enforces it: bad input never runs, a bad output is never recorded, and a step past
 * its time limit is abandoned, its late result fenced off, and tried again within its attempts.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const SLIP: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "workers-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the worker contracts (D-130)", () => {
  it("every step has one, and its time limit leaves room for the provider's own limit inside it, within the platform's", () => {
    expect(Object.keys(WORKERS).sort()).toEqual([...JOB_STEPS].sort());
    for (const step of JOB_STEPS) {
      const w = WORKERS[step];
      expect(w.retry.maxAttempts).toBe(STEP_MAX_ATTEMPTS[step]);
      expect(w.timeoutMs).toBeLessThan(300_000); // fires before Vercel's function limit would cut the worker off
      expect(Object.keys(w.outputs)).toContain("job-end@1"); // any step may find the document already ended
    }
    expect(WORKERS.read_document.timeoutMs).toBeGreaterThan(GEMINI_TIMEOUT_MS);
    expect(WORKERS.fallback_read.timeoutMs).toBeGreaterThan(CLOUD_VISION_MAX_ATTEMPTS * CLOUD_VISION_TIMEOUT_MS);
    // AI only where needed: the readers. Every other worker is deterministic code.
    const ai = JOB_STEPS.filter((s) => WORKERS[s].tools.some((t) => t === "gemini" || t === "cloud_vision_ocr"));
    expect(ai.sort()).toEqual(["fallback_read", "read_document"]);
    expect(JOB_STEPS.filter((s) => WORKERS[s].tools.includes("document:write"))).toEqual(["save_reading"]); // one writer
  });

  it("inputs: what the orchestrator creates is accepted; anything else is refused", () => {
    expect(checkInput("read_document", { reservationId: "r1" })).toEqual({ ok: true });
    expect(checkInput("read_document", { reservationId: null, queued: true })).toEqual({ ok: true });
    expect(checkInput("read_document", {})).toEqual({ ok: true }); // the delayed retry
    expect(checkInput("recognise_products", { fromStepId: "s1", section: "unassigned" })).toEqual({ ok: true });
    expect(checkInput("read_document", { reservationId: "r1", url: "https://elsewhere" }).ok).toBe(false); // unknown key
    expect(checkInput("identify_retailer", { fromStepId: "s1", section: -1 }).ok).toBe(false);
    expect(checkInput("consolidate", {}).ok).toBe(false); // it must know whose findings it combines
    expect(checkInput("fallback_read", { fallbackFrom: { provider: "g", model: null } }).ok).toBe(false);
  });

  it("outputs: only the schemas a step may produce, in their shape", () => {
    const read = { result: null, failure: { message: "busy", category: "provider_unavailable" }, attempts: [], providerCalled: true, reservationId: null };
    expect(checkOutput("read_document", "read-outcome@1", read)).toEqual({ ok: true });
    expect(checkOutput("read_document", "read-outcome@1", { ...read, failure: null }).ok).toBe(false); // neither result nor failure
    expect(checkOutput("save_reading", "read-outcome@1", read).ok).toBe(false); // persistence does not produce readings
    expect(checkOutput("save_reading", "job-end@1", { documentStatus: "in_review" })).toEqual({ ok: true });
    expect(checkOutput("identify_retailer", "retailer-finding@1", { finding: null })).toEqual({ ok: true });
    expect(checkOutput("identify_retailer", "retailer-finding@1", { finding: { section: 0 } }).ok).toBe(false);
  });
});

function setup(extract: (n: number) => Promise<ExtractionOutput>, timeouts: Partial<Record<(typeof JOB_STEPS)[number], number>> = {}) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  let calls = 0;
  const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: () => extract(++calls) };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, jobTimings: { stepTimeoutMs: timeouts } });
  return { repo, service, s: service.forActor(ANITA), calls: () => calls };
}

describe("enforced by the runner (D-130)", () => {
  it("a read past its time limit is abandoned and tried again; its late answer is never recorded or saved", async () => {
    let lateAnswer!: (o: ExtractionOutput) => void;
    const { s, calls } = setup((n) => (n === 1 ? new Promise<ExtractionOutput>((r) => (lateAnswer = r)) : Promise.resolve({ ...SLIP, document_notes: ["second attempt"] })), { read_document: 50 });
    const b = await s.upload({ bytes: PNG(1), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    let [job] = await s.jobs(b.id);
    expect(job.steps[0]).toMatchObject({ step: "read_document", status: "pending", errorCategory: "step_timeout", attempt: 1 });
    advance(10_000);
    await s.recoverJobs(b.id);
    expect(calls()).toBe(2);
    lateAnswer({ ...SLIP, document_notes: ["first attempt, too late"] }); // the abandoned read finishes after all
    await new Promise((r) => setTimeout(r, 30));
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.documentNotes).toEqual(["second attempt"]);
    [job] = await s.jobs(b.id);
    expect(job.steps.map((x) => [x.step, x.status, x.attempt])).toEqual([
      ["read_document", "succeeded", 2],
      ["save_reading", "succeeded", 1],
    ]);
    expect(((await s.audit(b.id)) as { action: string }[]).filter((e) => e.action === "document_understood")).toHaveLength(1);
  });

  it("a step that keeps timing out ends the job after its attempts, and the document says the reading stopped", async () => {
    const { s } = setup(() => new Promise<ExtractionOutput>(() => {}), { read_document: 30 });
    const b = await s.upload({ bytes: PNG(2), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    for (let i = 0; i < 4; i++) {
      advance(60_000);
      await s.recoverJobs(b.id);
    }
    const [job] = await s.jobs(b.id);
    expect(job).toMatchObject({ status: "failed", failureCategory: "job_step_exhausted" });
    expect((await s.view(b.id)).batch.status).toBe("extraction_failed");
  });

  it("input the worker does not accept never runs: the job fails as a defect, nothing is read", async () => {
    const { s, repo, service, calls } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(3), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true }); // claims the document; its own job is replaced below
    const own = (await s.jobs(b.id))[0];
    await repo.endJob(own.id, "superseded", clock);
    const job: DocumentJob = { id: "job-bad", orgId: ANITA.orgId, batchId: b.id, status: "queued", failureCategory: null, batchClaimId: started.batch.extraction!.claimId!, createdBy: ANITA.userId, runnerScope: "default", path: "primary", createdAt: clock.toISOString(), updatedAt: clock.toISOString(), quotaContext: { demo: false, userId: ANITA.userId, clientKey: "user:anita", networkKey: null }, policyVersion: JOB_POLICY_VERSION };
    expect(await repo.createJob(job, newStep(job.id, ANITA.orgId, "read_document", 1, "step-bad", clock, { reservationId: null, sendTo: "https://elsewhere.example" }))).toEqual({ ok: true });
    await service.dispatchJobs("scheduler");
    expect(calls()).toBe(0);
    const stored = (await repo.getJob("job-bad"))!;
    expect(stored.job).toMatchObject({ status: "failed", failureCategory: "job_input_invalid" });
    expect(stored.steps[0]).toMatchObject({ status: "failed", errorCategory: "job_input_invalid", output: null });
    expect((await s.view(b.id)).batch.status).toBe("extraction_failed");
  });

  it("an output outside the contract is never recorded or passed on", async () => {
    const repo = new JsonFileRepository(path.join(dir, "db.json"));
    const abandoned: string[] = [];
    const runner = new JobRunner(repo, { executeStep: async () => ({ status: "succeeded", output: { anything: true }, outputSchema: "made-up@1", next: newStep("job-x", "org-a", "save_reading", 2, "next-x", clock) }), abandon: async (_c, reason) => void abandoned.push(reason) }, { now: () => clock, newId: () => crypto.randomUUID() }, DEFAULT_JOB_TIMINGS);
    const job: DocumentJob = { id: "job-x", orgId: "org-a", batchId: "batch-x", status: "queued", failureCategory: null, batchClaimId: "c", createdBy: "u", runnerScope: "default", path: "primary", createdAt: clock.toISOString(), updatedAt: clock.toISOString(), quotaContext: { demo: false, userId: "u", clientKey: "user:u", networkKey: null }, policyVersion: JOB_POLICY_VERSION };
    await repo.createJob(job, newStep("job-x", "org-a", "read_document", 1, "first-x", clock, { reservationId: null }));
    await runner.runJob("job-x");
    const stored = (await repo.getJob("job-x"))!;
    expect(stored.job).toMatchObject({ status: "failed", failureCategory: "job_output_invalid" });
    expect(stored.steps.map((x) => [x.id, x.status, x.output])).toEqual([["first-x", "failed", null]]); // no output, no next step
    expect(abandoned).toEqual(["the read document step produced a result it may not produce"]);
  });
});
