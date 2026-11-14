import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as metricsRoute from "@/app/api/internal/jobs/metrics/route";
import type { ExtractionOutput } from "@/domain/extraction";
import { METRIC_ALERTS, jobMetrics, quantiles } from "@/domain/job-metrics";
import { JOB_POLICY_VERSION, type DocumentJob, type JobStep } from "@/domain/jobs";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, type Extractor } from "../ports";
import { BatchService } from "../service";

/**
 * D-133 (orchestration harness, M6): metrics computed from what jobs store, alerts from them, and the endpoint that
 * serves them. Costs are list-price estimates; nothing here is a production measurement.
 */
const T0 = Date.parse("2026-11-14T09:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const job = (id: string, over: Partial<DocumentJob> = {}): DocumentJob => ({ id, orgId: "org-a", batchId: `b-${id}`, status: "needs_review", failureCategory: null, batchClaimId: "c", createdBy: "u", runnerScope: "default", path: "primary", createdAt: at(0), updatedAt: at(200), quotaContext: { demo: false, userId: "u", clientKey: "user:u", networkKey: null }, policyVersion: JOB_POLICY_VERSION, ...over });
const step = (jobId: string, name: JobStep["step"], history: [number, number, JobStep["history"][number]["outcome"], string?][], output: unknown = null, status: JobStep["status"] = "succeeded"): JobStep => ({
  id: `${jobId}-${name}`, jobId, orgId: "org-a", step: name, stepKey: "", seq: name === "save_reading" ? 2 : 1, dependsOn: [], status, attempt: history.length, maxAttempts: 2, claimId: null, leaseUntil: null, nextRunAt: at(0), startedAt: at(history[0]?.[0] ?? 0), finishedAt: at(history.at(-1)?.[1] ?? 0), input: {}, output, outputSchema: output ? "read-outcome@1" : null, errorCategory: null, errorMessage: null,
  history: history.map(([s, e, outcome, detail], i) => ({ attempt: i + 1, claimId: `k${i}`, startedAt: at(s), endedAt: at(e), outcome, detail: detail ?? null })),
});
const tokens = { inputTokens: 1634, outputTokens: 1537, totalTokens: 3855 };
const readOk = { result: { schemaVersion: 1, source: { provider: "gemini", model: "gemini-3.6-flash" }, output: {} }, failure: null, providerCalled: true, reservationId: null, attempts: [{ n: 1, outcome: "error", tokens: null }, { n: 2, outcome: "answered", servedModel: "gemini-3.6-flash", tokens }] };
const readFail = { result: null, failure: { message: "busy", category: "provider_unavailable" }, providerCalled: true, reservationId: null, reader: { provider: "gemini", model: "gemini-3.6-flash" }, attempts: [{ n: 1, outcome: "error" }, { n: 2, outcome: "error" }, { n: 3, outcome: "timed_out" }] };

describe("the metrics calculation (D-133)", () => {
  it("quantiles from real values; none from none", () => {
    expect(quantiles([])).toEqual({ count: 0, p50Ms: null, p95Ms: null, maxMs: null });
    expect(quantiles([10, 20, 30, 40, 1000])).toEqual({ count: 5, p50Ms: 30, p95Ms: 1000, maxMs: 1000 });
  });

  it("per-step attempts, outcomes, waits and durations; queue wait; job time; provider failures; estimated cost", () => {
    const window = { from: new Date(T0 - 3_600_000), to: new Date(T0 + 3_600_000) };
    const m = jobMetrics(
      [
        // Waited 2 s for a slot (deferred), read in 120 s after one request error, saved in 1 s.
        { job: job("a"), steps: [step("a", "read_document", [[1, 2, "deferred"], [5, 125, "succeeded"]], readOk), step("a", "save_reading", [[126, 127, "succeeded"]])] },
        // A read that timed out once (a retry), then failed for good; the job failed.
        { job: job("b", { status: "failed", updatedAt: at(400) }), steps: [step("b", "read_document", [[0, 170, "retry", "step_timeout"], [180, 300, "succeeded"]], readFail)] },
      ],
      window,
    );
    expect(m.jobs).toEqual({ total: 2, byStatus: { needs_review: 1, failed: 1 }, fallbackPath: 0 });
    expect(m.steps.read_document).toMatchObject({ attempts: 3, succeeded: 2, retries: 1, timeouts: 1, waits: 1, duration: { count: 3, p50Ms: 120_000, maxMs: 170_000 } });
    expect(m.steps.save_reading).toMatchObject({ attempts: 1, succeeded: 1, duration: { p50Ms: 1_000 } });
    expect(m.queueWait).toMatchObject({ count: 2, maxMs: 5_000 }); // created → first real start (the wait is not a start)
    expect(m.jobTime).toMatchObject({ count: 2, maxMs: 400_000 });
    expect(m.reads).toEqual({ total: 2, failed: 1, byCategory: { provider_unavailable: 1 } });
    expect(m.providers.gemini).toEqual({ requests: 5, errors: 3, timeouts: 1, refused: 0, failureRate: 0.8 });
    // 1,634 input and 2,221 billed output tokens at $0.75 / $3.75 per million (gemini-3.6-flash list price).
    expect(m.cost).toEqual({ documentsPriced: 1, documentsUnpriced: 0, usdTotal: 0.009554, usdPerPricedDocument: 0.009554 });
    // 5 requests (the minimum to judge) with 80% failing is an alert; 2 jobs are too few for the job-rate alert.
    expect(m.alerts).toEqual(["provider gemini: 80% of 5 requests failed", "steps: 1 timed out"]);
  });

  it("an unlisted model is counted as unpriced, never guessed; alerts fire only with enough data", () => {
    const unpriced = { ...readOk, result: { ...readOk.result, source: { provider: "x", model: "unknown-model" } }, attempts: [{ n: 1, outcome: "answered", servedModel: "unknown-model", tokens }] };
    const many = Array.from({ length: METRIC_ALERTS.minJobs }, (_, i) => ({ job: job(`f${i}`, { status: "failed" }), steps: [step(`f${i}`, "read_document", [[0, 160, "succeeded"]], readFail)] }));
    const m = jobMetrics([{ job: job("u"), steps: [step("u", "read_document", [[0, 1, "succeeded"]], unpriced)] }, ...many], { from: new Date(T0), to: new Date(T0 + 1) });
    expect(m.cost).toMatchObject({ documentsPriced: 0, documentsUnpriced: 1, usdTotal: 0, usdPerPricedDocument: null });
    expect(m.alerts).toEqual(expect.arrayContaining([expect.stringMatching(/^provider gemini: 100% of 15 requests failed$/), expect.stringMatching(/^jobs: 5 of 6 failed$/), expect.stringMatching(/^reads: p95 160 s$/)]));
  });
});

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const SLIP: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const SECRET = "m".repeat(24) + "-metrics-secret-1234567890";
const g = globalThis as unknown as { batchService?: BatchService };

describe("metrics from real jobs (D-133)", () => {
  let dir: string;
  let clock: Date;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "metrics-"));
    clock = new Date("2026-11-14T09:00:00.000Z");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    delete g.batchService;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  function setup(answers: (ExtractionOutput | ExtractionError)[]) {
    let n = 0;
    const extractor: Extractor = {
      provider: "test-gemini",
      model: "g-1",
      demo: false,
      extract: async () => {
        const a = answers[Math.min(n++, answers.length - 1)];
        if (a instanceof Error) throw a;
        return a;
      },
    };
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor, now: () => clock, sleep: async () => {}, documentJobs: true });
    return { service, s: service.forActor({ userId: "anita", orgId: "org-a" }) };
  }

  it("readings that succeed and fail show up as such; the tick logs the alerts, at most every ten minutes", async () => {
    const { service, s } = setup([SLIP, ...Array.from({ length: 6 }, () => new ExtractionError("busy", "provider_unavailable"))]);
    for (let i = 1; i <= 7; i++) {
      const b = await s.upload({ bytes: PNG(i), originalName: `slip-${i}.png` });
      await (await s.startReading(b.id, { allowPaid: true })).finish();
      clock = new Date(clock.getTime() + 61_000); // a minute apart: the default limit is 6 readings a minute per user
    }
    const m = await service.jobMetrics();
    expect(m.jobs).toMatchObject({ total: 7, byStatus: { needs_review: 1, failed: 6 } });
    expect(m.reads).toEqual({ total: 7, failed: 6, byCategory: { provider_unavailable: 6 } });
    expect(m.steps.read_document).toMatchObject({ attempts: 7, succeeded: 7 }); // a provider failure is an outcome, not a step failure
    expect(m.alerts).toEqual(expect.arrayContaining(["jobs: 6 of 7 failed"]));
    const logged = () => (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => c[0] === "ALERT document-jobs metrics").length;
    await service.dispatchJobs("scheduler");
    expect(logged()).toBeGreaterThanOrEqual(1);
    const first = logged();
    await service.dispatchJobs("scheduler"); // a minute later: not again
    expect(logged()).toBe(first);
    clock = new Date(clock.getTime() + 11 * 60_000);
    await service.dispatchJobs("scheduler");
    expect(logged()).toBeGreaterThan(first);
  });

  it("the endpoint: the scheduler's secret only; counts, times and costs, no organisation or document data", async () => {
    const { service, s } = setup([SLIP]);
    const b = await s.upload({ bytes: PNG(9), originalName: "private-name.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    g.batchService = service;
    const post = (auth?: string, body: unknown = {}) => metricsRoute.POST(new Request("http://localhost/api/internal/jobs/metrics", { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) }));
    expect((await post(`Bearer ${SECRET}`)).status).toBe(404);
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    expect((await post("Bearer wrong")).status).toBe(401);
    expect(metricsRoute.GET().status).toBe(405);
    const ok = await post(`Bearer ${SECRET}`, { hours: 24 });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { data: { enabled: boolean; jobs: { total: number } } };
    expect(body.data).toMatchObject({ enabled: true, jobs: { total: 1 } });
    expect(JSON.stringify(body)).not.toMatch(/org-a|anita|private-name|Raju|Maggi/);
  });
});
