import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { StepCompletion } from "@/domain/jobs";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, type Extractor } from "../ports";
import { BatchService } from "../service";
import { DEFAULT_JOB_TIMINGS } from "./runner";

/**
 * D-118, harness Phase 3: the scheduler's tick works through due job steps when nobody is using the app. SIMULATED:
 * these tests call `dispatchJobs` directly (what the tick endpoint does); the real pg_cron + pg_net schedule on Supabase
 * is not exercised here (see DESIGN.md D-118 for the Preview test). No paid provider: a fake reader counts its calls.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const slip = (retailer: string): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f(retailer), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi Masala 70g"), quantity: f("40"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }],
  unassigned_rows: [],
  document_notes: [],
});
const ANITA = { userId: "anita", orgId: "org-a" };
const BHARAT = { userId: "bharat", orgId: "org-b" };
const PNG = (n = 0) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const LEASE = DEFAULT_JOB_TIMINGS.leaseMs;
const MIN = 60_000;

class HookedRepository extends JsonFileRepository {
  claims = 0;
  failClaim = false;
  beforeContext: (() => Promise<void>) | null = null;
  holdCompletion: ((completion: StepCompletion) => Promise<void>) | null = null;
  override async claimStep(...args: Parameters<JsonFileRepository["claimStep"]>) {
    this.claims++;
    if (this.failClaim) throw Object.assign(new Error("connection terminated"), { name: "PostgresError", code: "57P01" });
    return super.claimStep(...args);
  }
  override async listBatches(orgId: string, options?: { edits?: boolean }) {
    void options;
    await this.beforeContext?.();
    return super.listBatches(orgId);
  }
  override async completeStep(...args: Parameters<JsonFileRepository["completeStep"]>) {
    await this.holdCompletion?.(args[2]);
    return super.completeStep(...args);
  }
}

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "scheduler-"));
  clock = new Date("2026-11-14T09:01:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(read: (call: number) => Promise<ExtractionOutput> = async () => slip("Raju General Store"), opts: { jobs?: boolean; maxSteps?: number; claimBudgetMs?: number } = {}) {
  const repo = new HookedRepository(path.join(dir, "db.json"));
  let calls = 0;
  const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: async () => read(++calls) };
  const service = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo,
    extractor,
    now: () => clock,
    sleep: async () => {},
    documentJobs: opts.jobs ?? true,
    dispatchLimits: { ...(opts.maxSteps ? { maxSteps: opts.maxSteps } : {}), ...(opts.claimBudgetMs !== undefined ? { claimBudgetMs: opts.claimBudgetMs } : {}) },
  });
  return { repo, service, a: service.forActor(ANITA), b: service.forActor(BHARAT), calls: () => calls };
}
const gate = () => {
  let open!: () => void;
  return { opened: new Promise<void>((r) => (open = r)), open };
};
/** An upload whose request ended before it ran its job (browser closed, function stopped): the job waits, unstarted. */
async function uploadAndLeave(s: ReturnType<BatchService["forActor"]>, n = 0) {
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await s.startReading(b.id, { allowPaid: true }); // `finish` is never called
  return b.id;
}
const understoodCount = async (s: ReturnType<BatchService["forActor"]>, id: string) => ((await s.audit(id)) as { action: string }[]).filter((e) => e.action === "document_understood").length;

describe("the scheduler finishes work nobody is waiting for (D-118, simulated ticks)", () => {
  it("upload, then the browser closes: the next tick reads and saves the document; nothing is approved", async () => {
    const { service, a, calls } = setup();
    const id = await uploadAndLeave(a);
    expect((await a.view(id)).batch.status).toBe("extracting");
    const tick = await service.dispatchJobs("scheduler");
    expect(tick).toMatchObject({ outcome: "ok", claimed: 2, steps: [{ step: "read_document", outcome: "succeeded" }, { step: "save_reading", outcome: "succeeded" }] });
    const view = await a.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.orders).toEqual([]); // reading never approves; drafts only on a person's approval
    expect(calls()).toBe(1);
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("idle"); // nothing left
  });

  it("no eligible jobs: one small query, recorded as idle", async () => {
    const { service, repo } = setup();
    repo.claims = 0;
    const tick = await service.dispatchJobs("scheduler");
    expect(tick).toMatchObject({ outcome: "idle", claimed: 0, steps: [] });
    expect(repo.claims).toBe(1);
    expect((await repo.listRunnerTicks(5)).map((t) => t.outcome)).toEqual(["idle"]);
  });

  it("with jobs off a tick does nothing and records nothing", async () => {
    const { service, repo } = setup(undefined, { jobs: false });
    repo.claims = 0;
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("disabled");
    expect(repo.claims).toBe(0);
    expect(await repo.listRunnerTicks(5)).toEqual([]);
  });

  it("a worker crashes during the reading: once its lease runs out a tick reads again and saves once", async () => {
    const hold = gate();
    const { service, a, calls } = setup(async (n) => (n === 1 ? (await hold.opened, slip("Old Worker Store")) : slip("Raju General Store")));
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    void (await a.startReading(b.id, { allowPaid: true })).finish(); // this worker never returns
    await vi.waitFor(() => expect(calls()).toBe(1));
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("idle"); // lease still held: nothing is due
    advance(LEASE + 1000);
    await service.dispatchJobs("scheduler");
    expect((await a.view(b.id)).batch.review!.groups[0].retailerName.value).toBe("Raju General Store");
    expect(calls()).toBe(2);
    expect(await understoodCount(a, b.id)).toBe(1);
    hold.open();
  });

  it("a worker crashes after the read was recorded, before saving: the tick saves it without reading again", async () => {
    const { service, a, repo, calls } = setup();
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    repo.beforeContext = () => new Promise<never>(() => {}); // dies while saving
    void (await a.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect((await a.jobs(b.id))[0].steps.map((s) => s.status)).toEqual(["succeeded", "running"]));
    repo.beforeContext = null;
    advance(LEASE + 1000);
    await service.dispatchJobs("scheduler");
    expect((await a.view(b.id)).batch.status).toBe("in_review");
    expect(calls()).toBe(1);
  });

  it("a worker crashes after Gemini answered but before the step was recorded: the one case that reads again (bounded)", async () => {
    const { service, a, repo, calls } = setup();
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    let die = true;
    repo.holdCompletion = async (c) => {
      if (die && c.status === "succeeded" && [c.next].flat().some((x) => x?.step === "save_reading")) {
        die = false;
        await new Promise<never>(() => {}); // the answer is in memory only; the function stops here
      }
    };
    void (await a.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(calls()).toBe(1));
    advance(LEASE + 1000);
    await service.dispatchJobs("scheduler");
    expect(calls()).toBe(2); // the answer was never stored, so it is read once more (each start is a paid reading)
    expect((await a.view(b.id)).batch.status).toBe("in_review");
    expect(await understoodCount(a, b.id)).toBe(1);
  });

  it("a save step that fails for a moment is retried on schedule, not sooner", async () => {
    const { service, a, repo } = setup();
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    let failures = 1;
    repo.beforeContext = async () => {
      if (failures-- > 0) throw Object.assign(new Error("timeout"), { name: "PostgresError" });
    };
    await (await a.startReading(b.id, { allowPaid: true })).finish();
    expect((await a.jobs(b.id))[0].steps[1]).toMatchObject({ status: "pending", errorCategory: "step_error" });
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("idle"); // the 5 s wait has not passed
    advance(6_000);
    expect((await service.dispatchJobs("scheduler")).steps).toEqual([expect.objectContaining({ step: "save_reading", attempt: 2, outcome: "succeeded" })]);
    expect((await a.view(b.id)).batch.status).toBe("in_review");
  });

  it("retry limits hold: a save that never works ends the job after its attempts, ticks then stop picking it up", async () => {
    const { service, a, repo } = setup();
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    repo.beforeContext = async () => {
      throw Object.assign(new Error("down"), { name: "PostgresError" });
    };
    await (await a.startReading(b.id, { allowPaid: true })).finish();
    for (let i = 0; i < 12; i++) {
      advance(10 * MIN);
      await service.dispatchJobs("scheduler");
    }
    repo.beforeContext = null;
    const [job] = await a.jobs(b.id);
    expect(job).toMatchObject({ status: "failed", failureCategory: "job_step_exhausted", steps: [{ status: "succeeded" }, { status: "failed", attempt: 5 }] });
    expect((await a.view(b.id)).batch.status).toBe("extraction_failed");
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("idle");
  });
});

describe("provider failures are not retried behind anyone's back (D-118)", () => {
  it.each([
    ["temporary (503)", new ExtractionError("Gemini is temporarily unavailable (503). Nothing was read.", "provider_unavailable"), "provider_unavailable"],
    ["permanent (credentials)", new ExtractionError("Gemini rejected the server's credentials.", "credentials"), "credentials"],
  ])("%s: saved as the document's failure once; later ticks do not call the provider again", async (_label, error, category) => {
    const { service, a, calls } = setup(async () => Promise.reject(error));
    const id = await uploadAndLeave(a);
    await service.dispatchJobs("scheduler");
    for (let i = 0; i < 3; i++) {
      advance(10 * MIN);
      await service.dispatchJobs("scheduler");
    }
    expect(calls()).toBe(1);
    const view = await a.view(id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.canRetryExtraction).toBe(true); // a person decides whether to read again
    expect((await a.jobs(id))[0]).toMatchObject({ status: "failed", failureCategory: category });
  });
});

describe("concurrency, cancellation and superseding (D-118)", () => {
  it("five ticks at once over three waiting documents: every step once, every document read once", async () => {
    const { service, a, calls } = setup();
    const ids = [await uploadAndLeave(a, 1), await uploadAndLeave(a, 2), await uploadAndLeave(a, 3)];
    const ticks = await Promise.all(Array.from({ length: 5 }, () => service.dispatchJobs("scheduler")));
    expect(ticks.reduce((n, t) => n + t.claimed, 0)).toBe(6);
    expect(calls()).toBe(3);
    for (const id of ids) {
      expect((await a.view(id)).batch.status).toBe("in_review");
      expect(await understoodCount(a, id)).toBe(1);
    }
  });

  it("a tick and a status check race for the same job: one reading", async () => {
    const { service, a, calls } = setup();
    const id = await uploadAndLeave(a);
    await Promise.all([service.dispatchJobs("scheduler"), a.recoverJobs(id), service.dispatchJobs("scheduler")]);
    expect(calls()).toBe(1);
    expect(await understoodCount(a, id)).toBe(1);
  });

  it("a job cancelled while waiting for its retry: ticks leave it alone", async () => {
    const { service, a, repo } = setup();
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    let once = true;
    repo.beforeContext = async () => {
      if (once) {
        once = false;
        throw Object.assign(new Error("timeout"), { name: "PostgresError" });
      }
    };
    await (await a.startReading(b.id, { allowPaid: true })).finish(); // the save waits for its retry
    await a.cancel(b.id);
    advance(10 * MIN);
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("idle");
    expect((await a.view(b.id)).batch.status).toBe("cancelled");
    expect((await a.jobs(b.id))[0].status).toBe("cancelled");
  });

  it("a job superseded by a newer Retry: ticks run only the newer job", async () => {
    const hold = gate();
    const { service, a, calls } = setup(async (n) => (n === 1 ? (await hold.opened, slip("Old Store")) : slip("New Store")));
    const b = await a.upload({ bytes: PNG(), originalName: "slip.png" });
    void (await a.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(calls()).toBe(1));
    advance(6 * MIN); // stuck; a person presses Retry, and that request ends before running its job
    await a.startReading(b.id, { allowPaid: true });
    const tick = await service.dispatchJobs("scheduler");
    expect(tick.claimed).toBe(2);
    hold.open();
    expect((await a.jobs(b.id)).map((j) => j.status).sort()).toEqual(["needs_review", "superseded"]);
    expect((await a.view(b.id)).batch.review!.groups[0].retailerName.value).toBe("New Store");
  });

  it("bounded: a tick claims at most its step limit, and nothing after its claim budget", async () => {
    const one = setup(undefined, { maxSteps: 1 });
    await uploadAndLeave(one.a, 1);
    expect((await one.service.dispatchJobs("scheduler")).claimed).toBe(1);
    expect((await one.service.dispatchJobs("scheduler")).claimed).toBe(1);
    await rm(dir, { recursive: true, force: true });
    const none = setup(undefined, { claimBudgetMs: 0 });
    await uploadAndLeave(none.a, 2);
    expect((await none.service.dispatchJobs("scheduler")).claimed).toBe(0);
  });
});

describe("organisation isolation and failures of the scheduler itself (D-118)", () => {
  it("one tick serves two organisations, each document saved in its own; the run record holds no organisation data", async () => {
    const { service, a, b, repo } = setup();
    const ida = await uploadAndLeave(a, 1);
    const idb = await uploadAndLeave(b, 2);
    await service.dispatchJobs("scheduler");
    expect((await a.view(ida)).batch.status).toBe("in_review");
    expect((await b.view(idb)).batch.status).toBe("in_review");
    await expect(a.view(idb)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(b.jobs(ida)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const [tick] = await repo.listRunnerTicks(1);
    expect(JSON.stringify(tick)).not.toMatch(/org-a|org-b|Raju|anita|bharat/);
    expect(Object.keys(tick.steps[0]).sort()).toEqual(["attempt", "jobId", "outcome", "step"]);
  });

  it("the database fails during a tick: reported and recorded; the next tick does the work", async () => {
    const { service, a, repo } = setup();
    const id = await uploadAndLeave(a);
    repo.failClaim = true;
    const failed = await service.dispatchJobs("scheduler");
    expect(failed).toMatchObject({ outcome: "error", errorCategory: "PostgresError:57P01", claimed: 0 });
    repo.failClaim = false;
    advance(MIN); // the next minute's tick
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("ok");
    expect((await a.view(id)).batch.status).toBe("in_review");
    expect((await repo.listRunnerTicks(5)).map((t) => t.outcome)).toEqual(["ok", "error"]);
  });

  it("the run record is kept 14 days, trimmed by the first tick of an hour", async () => {
    const { service, repo } = setup();
    await service.dispatchJobs("scheduler");
    advance(15 * 24 * 60 * MIN);
    clock = new Date(Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate(), clock.getUTCHours() + 1, 0, 0));
    await service.dispatchJobs("scheduler");
    expect((await repo.listRunnerTicks(10)).length).toBe(1);
  });
});

describe("Preview and Production share one database: each runs only its own jobs (D-118 review)", () => {
  it("a tick, a status check or a Retry in one environment never claims the other's job", async () => {
    const repo = new HookedRepository(path.join(dir, "db.json"));
    const reads = { preview: 0, production: 0 };
    const make = (scope: "preview" | "production") =>
      new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: { provider: "test-reader", model: scope, demo: false, extract: async () => (reads[scope]++, slip(`${scope} store`)) }, now: () => clock, sleep: async () => {}, documentJobs: true, jobScope: scope });
    const preview = make("preview");
    const production = make("production");
    const prodDoc = await uploadAndLeave(production.forActor(ANITA), 1);
    const previewDoc = await uploadAndLeave(preview.forActor(BHARAT), 2);
    expect((await preview.dispatchJobs("scheduler")).claimed).toBe(2);
    expect(reads).toEqual({ preview: 1, production: 0 }); // the Preview tick took only the Preview job
    expect(await preview.forActor(ANITA).recoverJobs(prodDoc)).toBe(0); // nor through a status check on its own deployment
    expect((await production.forActor(ANITA).view(prodDoc)).batch.status).toBe("extracting");
    await production.dispatchJobs("scheduler");
    expect(reads).toEqual({ preview: 1, production: 1 });
    expect((await production.forActor(ANITA).view(prodDoc)).batch.review!.groups[0].retailerName.value).toBe("production store");
    expect((await preview.forActor(BHARAT).view(previewDoc)).batch.review!.groups[0].retailerName.value).toBe("preview store");
  });
});

describe("no duplicate retailers or draft orders after scheduled processing (D-118)", () => {
  it("drafts only on approval, once per retailer; later ticks change nothing", async () => {
    const { service, a } = setup();
    const id = await uploadAndLeave(a);
    await service.dispatchJobs("scheduler");
    let view = await a.view(id);
    for (const issue of view.issues) if (issue.code === "RETAILER_NOT_CONFIRMED") await a.answerPlacement(id, { target: issue.groupId!, choice: { kind: "new" }, expectedRevision: (await a.view(id)).batch.revision });
    view = await a.view(id);
    const approved = await a.confirm(id, view.batch.revision);
    expect(approved.orders.map((o) => o.header.partyName)).toEqual(["Raju General Store"]);
    advance(10 * MIN);
    expect((await service.dispatchJobs("scheduler")).outcome).toBe("idle");
    expect((await a.orders()).orders).toHaveLength(1);
    expect((await a.retailers()).filter((r) => r.name === "Raju General Store")).toHaveLength(1);
  });
});
