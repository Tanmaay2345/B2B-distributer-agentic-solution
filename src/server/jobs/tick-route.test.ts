import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as tickRoute from "@/app/api/internal/jobs/tick/route";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "../ports";
import { AgentService } from "../agent/orchestrator";
import { RuleBasedInterpreter } from "../voice/offline";
import { BatchService } from "../service";

/**
 * D-118: the tick endpoint is the scheduler's only door. It exists only with a long secret configured, refuses anything
 * without that secret, and never runs work for a GET. With the right secret it answers at once and the run continues
 * after the answer.
 */

const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));

const SECRET = "s".repeat(24) + "-test-secret-1234567890";
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const SLIP: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };
const g = globalThis as unknown as { batchService?: BatchService; agentService?: AgentService; repo?: JsonFileRepository };
let dir: string;
let repo: JsonFileRepository;
let reads = 0;

function install(jobs: boolean) {
  const extractor: Extractor = { provider: "test-reader", model: "t", demo: false, extract: async () => (reads++, SLIP) };
  g.batchService = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, documentJobs: jobs });
  return g.batchService;
}
const post = (auth?: string, body: unknown = { trigger: "scheduler" }) =>
  tickRoute.POST(new Request("http://localhost/api/internal/jobs/tick", { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) }));
const flush = async () => {
  while (background.length) await background.shift()!();
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tick-"));
  repo = new JsonFileRepository(path.join(dir, "db.json"));
  reads = 0;
  background.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  delete g.batchService;
  delete g.agentService;
  delete g.repo;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the scheduler's tick endpoint (D-118)", () => {
  it("does not exist without a secret, or with one shorter than 32 characters", async () => {
    install(true);
    vi.stubEnv("JOB_RUNNER_SECRET", "");
    expect((await post(`Bearer ${SECRET}`)).status).toBe(404);
    vi.stubEnv("JOB_RUNNER_SECRET", "short-secret");
    expect((await post("Bearer short-secret")).status).toBe(404);
    expect(background).toHaveLength(0);
  });

  it("refuses a missing, wrong or differently formatted secret; nothing runs", async () => {
    install(true);
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    for (const auth of [undefined, "Bearer wrong", `Basic ${SECRET}`, SECRET, `Bearer ${SECRET}x`, "Bearer "]) {
      expect((await post(auth)).status).toBe(401);
    }
    expect(background).toHaveLength(0);
  });

  it("a GET is never a run", async () => {
    install(true);
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    const res = tickRoute.GET();
    expect(res.status).toBe(405);
    expect(background).toHaveLength(0);
  });

  it("the right secret: 202 at once, and the run after the answer works through waiting documents", async () => {
    const service = install(true);
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    const s = service.forActor({ userId: "u", orgId: "o" });
    const b = await s.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]), originalName: "slip.png" });
    await s.startReading(b.id, { allowPaid: true }); // the upload's own run never happened
    const res = await post(`Bearer ${SECRET}`);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, data: { accepted: true, jobs: true } });
    expect(reads).toBe(0); // nothing ran before the answer
    await flush();
    expect(reads).toBe(1);
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    expect((await repo.listRunnerTicks(1))[0]).toMatchObject({ trigger: "scheduler", outcome: "ok", claimed: 2 });
  });

  it("with jobs off it answers and does nothing", async () => {
    install(false);
    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    const res = await post(`Bearer ${SECRET}`, { trigger: "manual" });
    expect(await res.json()).toEqual({ ok: true, data: { accepted: true, jobs: false } });
    await flush();
    expect(await repo.listRunnerTicks(5)).toEqual([]);
  });
});

describe("one tick also advances the agent tasks following jobs — no browser involved (D-144)", () => {
  it("a task following a reading: one POST with the secret runs the due step and brings the task to approval", async () => {
    let clock = new Date("2026-11-14T05:00:00.000Z");
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0, 1]);
    const calls = { fallback: 0 };
    const primary: Extractor = {
      provider: "gemini",
      model: "g",
      demo: false,
      extract: async () => {
        clock = new Date(clock.getTime() + 130_000); // past the request's budget (D-140)
        throw new ExtractionError("Gemini did not answer in time", "provider_timeout");
      },
    };
    const fallbackDocumentReader = { ...readerFromExtractor({ provider: "google-cloud-vision", model: "v", demo: false, extract: async () => (calls.fallback++, structuredClone(SLIP)) }), kind: "ocr" as const };
    const batches = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: primary, fallbackDocumentReader, now: () => clock, sleep: async () => {}, documentJobs: true });
    const agent = new AgentService({ batches, repo, interpreter: new RuleBasedInterpreter(), now: () => clock, background: false });
    g.batchService = batches;
    g.repo = repo;
    g.agentService = agent;
    const owner = { userId: "anita", orgId: "org-a" };
    await batches.forActor(owner).upload({ bytes: PNG, originalName: "slip.png" });
    const planned = await agent.forActor(owner).start({ text: "Process today's slips and prepare draft orders for each retailer." });
    const t = await agent.forActor(owner).confirmPlan(planned.id, { revision: planned.revision, allowPaidExtraction: true });
    expect(t.following).toBeTruthy();

    vi.stubEnv("JOB_RUNNER_SECRET", SECRET);
    expect((await post(`Bearer ${SECRET}`)).status).toBe(202);
    await flush(); // what after() runs once the scheduler's request has been answered
    const after = await agent.forActor(owner).get(t.id);
    expect(after.state).toBe("awaiting_approval");
    expect(after.following ?? null).toBeNull();
    expect(calls.fallback).toBe(1);
    expect(after.documents.every((d) => d.orderIds.length === 0)).toBe(true); // approval is still the person's
  });
});
