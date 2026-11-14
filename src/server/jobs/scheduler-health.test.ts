import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as healthRoute from "@/app/api/internal/jobs/health/route";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { dispatchLimits } from "../container";
import type { Extractor } from "../ports";
import { BatchService, DEFAULT_READING_LIMITS } from "../service";
import { HEALTH_LIMITS } from "./dispatcher";
import { DEFAULT_JOB_TIMINGS } from "./runner";

/**
 * D-129 (orchestration harness, M2): the scheduler runs steps in parallel within one tick, drains a queue with nobody's
 * browser open, and says when it is not running or not keeping up (health check, alert lines). Local repository with
 * simulated ticks; PostgreSQL across connection pools in jobs-postgres.test.ts.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const slip = (n: number): ExtractionOutput => ({ is_sales_document: true, retailer_groups: [{ retailer_name: f(`Store ${n}`), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] });
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n & 255, n >> 8]);
const SECRET = "h".repeat(24) + "-health-secret-1234567890";
const g = globalThis as unknown as { batchService?: BatchService };

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "sched-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(opts: { parallel?: number; maxSteps?: number; concurrent?: number; readMs?: number } = {}) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  let active = 0;
  const stats = { reads: 0, most: 0 };
  let n = 0;
  const extractor: Extractor = {
    provider: "test-paid-reader",
    model: "t-1",
    demo: false,
    extract: async () => {
      const mine = ++n;
      stats.reads++;
      active++;
      stats.most = Math.max(stats.most, active);
      await new Promise((r) => setTimeout(r, opts.readMs ?? 20));
      active--;
      return slip(mine);
    },
  };
  const c = opts.concurrent ?? 50;
  const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 500, concurrent: c }, organisation: { perDay: 500, perMinute: 500, concurrent: c }, user: { perDay: 500, perMinute: 500 }, provider: { perDay: 2000, perMinute: 2000, tokensPerDay: 10_000_000 } };
  const service = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo,
    extractor,
    now: () => clock,
    random: () => 0,
    sleep: async () => {},
    documentJobs: true,
    readingLimits,
    orgLimits: { readingsPerDay: 500 },
    dispatchLimits: { ...(opts.parallel ? { parallel: opts.parallel } : {}), ...(opts.maxSteps ? { maxSteps: opts.maxSteps } : {}) },
  });
  return { repo, service, s: service.forActor({ userId: "anita", orgId: "org-a" }), other: service.forActor({ userId: "bharat", orgId: "org-b" }), stats };
}
/** Uploaded and started; the request ends before running anything (as if the browser closed at once). */
async function leave(s: ReturnType<BatchService["forActor"]>, n: number) {
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await s.startReading(b.id, { allowPaid: true }); // finish() never called
  return b.id;
}

describe("parallel ticks (D-129)", () => {
  it("one tick runs independent steps side by side, up to its limit (before: one after another)", async () => {
    const { service, s, stats } = setup({ parallel: 4, readMs: 40 });
    const ids = [];
    for (let i = 1; i <= 4; i++) ids.push(await leave(s, i));
    const tick = await service.dispatchJobs("scheduler");
    expect(stats.most).toBe(4); // measured: four readings at the same time
    expect(tick.steps.filter((x) => x.step === "read_document")).toHaveLength(4);
    expect(tick.steps.every((x) => x.outcome === "succeeded")).toBe(true);
    const sequential = setup({ parallel: 1, readMs: 20 });
    await rm(path.join(dir, "db.json"), { force: true });
    for (let i = 11; i <= 13; i++) await leave(sequential.s, i);
    await sequential.service.dispatchJobs("scheduler");
    expect(sequential.stats.most).toBe(1);
  });

  it("nobody's browser is open: a queue of nine documents over three reading slots drains on minute ticks, each read once", async () => {
    const { service, s, other, stats } = setup({ parallel: 4, concurrent: 3, readMs: 10 });
    const ids: { s: typeof s; id: string }[] = [];
    for (let i = 1; i <= 9; i++) {
      const who = i % 2 ? s : other; // two distributors
      ids.push({ s: who, id: await leave(who, i) });
    }
    let ticks = 0;
    for (; ticks < 20; ticks++) {
      await service.dispatchJobs("scheduler");
      const open = await Promise.all(ids.map(async ({ s: who, id }) => (await who.view(id)).batch.status === "extracting"));
      if (!open.some(Boolean)) break;
      advance(61_000);
    }
    expect(stats.reads).toBe(9);
    expect(stats.most).toBeLessThanOrEqual(3);
    for (const { s: who, id } of ids) {
      expect((await who.view(id)).batch.status).toBe("in_review");
      const read = (await who.jobs(id))[0].steps.find((x) => x.step === "read_document")!;
      expect(read).toMatchObject({ status: "succeeded", attempt: 1 });
    }
    expect(ticks).toBeLessThanOrEqual(8); // three slots, four steps a tick, a minute apart
    expect((await service.schedulerHealth()).ok).toBe(true);
  });

  it("three ticks at once with parallel workers: no step twice, no document read twice", async () => {
    const { service, s, stats } = setup({ parallel: 4, readMs: 30 });
    for (let i = 1; i <= 6; i++) await leave(s, i);
    const ticks = await Promise.all([service.dispatchJobs("scheduler"), service.dispatchJobs("scheduler"), service.dispatchJobs("scheduler")]);
    const steps = ticks.flatMap((t) => t.steps).filter((x) => x.outcome !== "claim_lost");
    expect(new Set(steps.map((x) => `${x.jobId}:${x.step}`)).size).toBe(steps.length);
    expect(stats.reads).toBe(6);
  });

  it("a worker that fails does not hold up the others in the same tick: they finish, it is retried later", async () => {
    const { service, repo, s } = setup({ parallel: 4 });
    const good1 = await leave(s, 1);
    const bad = await leave(s, 2);
    const good2 = await leave(s, 3);
    const getBatch = repo.getBatch.bind(repo);
    vi.spyOn(repo, "getBatch").mockImplementation(async (id: string) => {
      if (id === bad) throw Object.assign(new Error("connection terminated"), { name: "PostgresError" });
      return getBatch(id);
    });
    const tick = await service.dispatchJobs("scheduler");
    expect(tick.outcome).toBe("ok");
    expect((await s.view(good1)).batch.status).toBe("in_review");
    expect((await s.view(good2)).batch.status).toBe("in_review");
    vi.mocked(repo.getBatch).mockRestore();
    const [badJob] = await s.jobs(bad);
    expect(badJob.steps[0]).toMatchObject({ step: "read_document", status: "pending", errorCategory: "step_error", attempt: 1 });
    advance(10_000); // its retry is due: the next tick finishes it
    await service.dispatchJobs("scheduler");
    expect((await s.view(bad)).batch.status).toBe("in_review");
  });

  it("limits come from the environment, within bounds", () => {
    expect(dispatchLimits({ JOB_DISPATCH_MAX_STEPS: "12", JOB_DISPATCH_PARALLEL: "6" } as unknown as NodeJS.ProcessEnv)).toEqual({ maxSteps: 12, parallel: 6 });
    expect(dispatchLimits({ JOB_DISPATCH_MAX_STEPS: "0", JOB_DISPATCH_PARALLEL: "99" } as unknown as NodeJS.ProcessEnv)).toEqual({});
    expect(dispatchLimits({} as unknown as NodeJS.ProcessEnv)).toEqual({});
  });
});

describe("scheduler health (D-129)", () => {
  it("work waiting and no tick: not ok (the schedule stopped); after a tick: ok; idle: ok", async () => {
    const { service, s } = setup();
    expect((await service.schedulerHealth()).ok).toBe(true); // nothing waiting
    await leave(s, 1);
    expect(await service.schedulerHealth()).toMatchObject({ ok: false, problems: ["no_recent_tick"], dueSteps: 1, queuedJobs: 1, lastTickAt: null });
    await service.dispatchJobs("scheduler");
    expect(await service.schedulerHealth()).toMatchObject({ ok: true, dueSteps: 0, queuedJobs: 0 });
  });

  it("a backlog older than allowed, and expired leases nobody took over, are problems; the tick logs an alert line", async () => {
    const { service, s } = setup({ concurrent: 0 }); // nothing can be read: the queue only grows
    await leave(s, 1);
    await service.dispatchJobs("scheduler");
    advance(HEALTH_LIMITS.backlogWithinMs + 60_000);
    await service.dispatchJobs("scheduler");
    const h = await service.schedulerHealth();
    expect(h.ok).toBe(false);
    expect(h.problems).toContain("backlog");
    expect((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.some((c) => c[0] === "ALERT document-jobs")).toBe(true);
    // A worker dies mid-step and no tick comes: the expired lease is reported.
    const second = setup();
    await rm(path.join(dir, "db.json"), { force: true });
    const b = await second.s.upload({ bytes: PNG(9), originalName: "x.png" });
    await second.s.startReading(b.id, { allowPaid: true });
    await second.repo.claimStep({}, "dead-worker", clock, DEFAULT_JOB_TIMINGS.leaseMs);
    advance(DEFAULT_JOB_TIMINGS.leaseMs + HEALTH_LIMITS.tickWithinMs);
    expect((await second.service.schedulerHealth()).problems).toEqual(expect.arrayContaining(["expired_leases"]));
  });

  it("a busy scheduler is not reported as stopped: a run that took minutes is recorded when it ends, and that is what counts", async () => {
    const { service, repo, s } = setup();
    await leave(s, 1);
    // Every recent run spent four minutes on paid readings: each started over three minutes ago but ended moments ago.
    for (const m of [6, 5, 4]) {
      await repo.recordRunnerTick({ id: `t${m}`, trigger: "scheduler", startedAt: new Date(clock.getTime() - m * 60_000).toISOString(), finishedAt: new Date(clock.getTime() - (m - 4) * 60_000 - 10_000).toISOString(), claimed: 4, outcome: "ok", errorCategory: null, steps: [] });
    }
    const h = await service.schedulerHealth();
    expect(h.problems).not.toContain("no_recent_tick");
    expect(h.lastTickAt).toBe(new Date(clock.getTime() - 10_000).toISOString()); // the most recent end
  });

  it("runs that keep failing are a problem", async () => {
    const { service, repo, s } = setup();
    await leave(s, 1);
    vi.spyOn(repo, "claimStep").mockRejectedValue(Object.assign(new Error("connection refused"), { name: "PostgresError" }));
    for (let i = 0; i < HEALTH_LIMITS.failingTicks; i++) await service.dispatchJobs("scheduler");
    expect((await service.schedulerHealth()).problems).toContain("ticks_failing");
  });
});

describe("the health endpoint (D-129)", () => {
  const post = (auth?: string) => healthRoute.POST(new Request("http://localhost/api/internal/jobs/health", { method: "POST", headers: auth ? { authorization: auth } : {} }));

  it("exists only with the scheduler's secret: 404 without one configured, 401 with a wrong one, never for a GET", async () => {
    const { service } = setup();
    g.batchService = service;
    expect((await post(`Bearer ${SECRET}`)).status).toBe(404);
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    expect((await post()).status).toBe(401);
    expect((await post("Bearer wrong")).status).toBe(401);
    expect(healthRoute.GET().status).toBe(405);
  });

  it("200 when healthy, 503 when the schedule has stopped with work waiting; counts and times only", async () => {
    const { service, s } = setup();
    g.batchService = service;
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    const ok = await post(`Bearer ${SECRET}`);
    expect(ok.status).toBe(200);
    await leave(s, 1);
    const stalled = await post(`Bearer ${SECRET}`);
    expect(stalled.status).toBe(503);
    const body = (await stalled.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({ jobs: true, ok: false, problems: ["no_recent_tick"], dueSteps: 1 });
    expect(JSON.stringify(body)).not.toMatch(/org-a|anita|slip-1|Store/); // no organisation, user or document data
  });
});
