import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { Batch } from "@/domain/types";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import type { Extractor } from "../ports";
import { BatchService } from "../service";
import { DEFAULT_JOB_TIMINGS } from "./runner";

/**
 * D-117, harness Phase 2: readings as durable jobs. A worker that stops (a request cut off) leaves a step whose lease
 * runs out; any later call picks it up. A finished step is never run again, a stale worker can write neither the job
 * nor the document, and a job only ever sees its own organisation. Review and approval work as before.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string) => ({ product_name: f(product), quantity: f(qty), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi Masala 70g", "40"), row("Parle-G 100g", "24")] },
    { retailer_name: f("Patel Kirana Store"), delivery_date_or_instructions: none, rows: [row("Tata Salt 1kg", "10")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const OTHER_ORG = { userId: "bharat", orgId: "org-b" };
const PNG = (n = 0) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const LEASE = DEFAULT_JOB_TIMINGS.leaseMs;
const MIN = 60 * 1000;

/** The local repository with hooks: hold or fail a chosen call, and count calls. */
class HookedRepository extends JsonFileRepository {
  beforeGetJob: (() => Promise<void>) | null = null;
  beforeContext: (() => Promise<void>) | null = null;
  override async getJob(id: string) {
    await this.beforeGetJob?.();
    return super.getJob(id);
  }
  override async listBatches(orgId: string, options?: { edits?: boolean }) {
    await this.beforeContext?.(); // the save step loads the organisation's records (integration context) first
    void options;
    return super.listBatches(orgId);
  }
}

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "jobs-"));
  clock = new Date("2026-11-13T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(read: (call: number) => Promise<ExtractionOutput>, opts: { jobs?: boolean } = {}) {
  const repo = new HookedRepository(path.join(dir, "db.json"));
  let calls = 0;
  const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: async () => read(++calls) };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: opts.jobs ?? true });
  return { repo, service, s: service.forActor(ANITA), other: service.forActor(OTHER_ORG), calls: () => calls };
}
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};
const auditActions = async (s: ReturnType<BatchService["forActor"]>, id: string) => ((await s.audit(id)) as { action: string }[]).map((e) => e.action);

describe("a reading is a durable job (D-117)", () => {
  it("upload → job → retailer review → approval: the same result as before, one read, one save, one draft per retailer", async () => {
    const { s, repo, calls } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    expect(started.batch.status).toBe("extracting");
    await started.finish();
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store", "Patel Kirana Store"]);
    expect(calls()).toBe(1);
    const [job] = await s.jobs(b.id);
    expect(job).toMatchObject({ status: "needs_review", steps: [{ step: "read_document", status: "succeeded", attempt: 1 }, { step: "save_reading", status: "succeeded", attempt: 1 }] });
    expect(JSON.stringify(job)).not.toMatch(/claim|quota|clientKey/i); // the summary shows no claim ids or quota context
    expect((await auditActions(s, b.id)).filter((a) => a === "document_understood")).toHaveLength(1);
    // Approval is unchanged and still a person's decision: nothing was approved by the job.
    expect(view.orders).toEqual([]);
    const blocking = view.issues.filter((i) => i.severity === "blocking");
    for (const issue of blocking) if (issue.code === "RETAILER_NOT_CONFIRMED") await s.answerPlacement(b.id, { target: issue.groupId!, choice: { kind: "new" }, expectedRevision: (await s.view(b.id)).batch.revision });
    const approved = await s.confirm(b.id, (await s.view(b.id)).batch.revision);
    expect(approved.orders.map((o) => o.header.partyName)).toEqual(["Raju General Store", "Patel Kirana Store"]);
    expect(await repo.claimStep({}, "late", clock, LEASE)).toBeNull(); // nothing left to run
  });

  it("with the flag off nothing changes: no job is created", async () => {
    const { s } = setup(async () => SLIP, { jobs: false });
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    expect(await s.jobs(b.id)).toEqual([]);
  });

  it("a second request to read the same document starts nothing (no second job, no second read)", async () => {
    const hold = gate();
    const { s, calls } = setup(async () => (await hold.opened, SLIP));
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const first = await s.startReading(b.id, { allowPaid: true });
    const done = first.finish();
    await expect(s.startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "INVALID_STATE" });
    hold.open();
    await done;
    expect(await s.jobs(b.id)).toHaveLength(1);
    expect(calls()).toBe(1);
  });
});

describe("crashes and interrupted requests (D-117)", () => {
  it("the request dies after the read was stored: the save is resumed by a later check, and the paid read is not repeated", async () => {
    const { s, repo, calls } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    // The worker is cut off as it starts saving: it never comes back.
    let failNext = true;
    repo.beforeContext = async () => {
      if (failNext) {
        failNext = false;
        await new Promise<never>(() => {}); // hangs forever, like a function the platform stopped
      }
    };
    void started.finish();
    await vi.waitFor(async () => expect((await s.jobs(b.id))[0].steps.map((x) => x.status)).toEqual(["succeeded", "running"]));
    expect((await s.view(b.id)).batch.status).toBe("extracting");
    advance(LEASE + 1000); // the dead worker's lease runs out
    expect(await s.recoverJobs(b.id)).toBe(1); // e.g. the page's next status check
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    expect(calls()).toBe(1); // the stored read was used: nothing paid twice
    const [job] = await s.jobs(b.id);
    expect(job).toMatchObject({ status: "needs_review", steps: [{ status: "succeeded", attempt: 1 }, { status: "succeeded", attempt: 2 }] });
  });

  it("the request dies during the paid read: after the lease another worker reads again under a new reservation, and the old worker's late answer changes nothing", async () => {
    const hold = gate();
    const answers = [{ ...SLIP, document_notes: ["first worker"] }, { ...SLIP, document_notes: ["second worker"] }];
    const { s, calls } = setup(async (n) => (n === 1 ? (await hold.opened, answers[0]) : answers[1]));
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    const firstDone = started.finish();
    await vi.waitFor(() => expect(calls()).toBe(1));
    advance(6 * MIN); // past the step lease and the reservation's lease: the first worker is presumed dead
    expect(await s.recoverJobs(b.id)).toBe(2); // read again, then save
    expect(calls()).toBe(2);
    let view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.documentNotes).toEqual(["second worker"]);
    hold.open(); // the first worker comes back late
    await firstDone;
    view = await s.view(b.id);
    expect(view.batch.review!.documentNotes).toEqual(["second worker"]);
    expect((await auditActions(s, b.id)).filter((a) => a === "document_understood")).toHaveLength(1);
    const [job] = await s.jobs(b.id);
    expect(job.steps[0]).toMatchObject({ step: "read_document", status: "succeeded", attempt: 2 });
  });

  it("a step that keeps failing is tried a bounded number of times, then the job fails and the document says so", async () => {
    const { s, repo } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    repo.beforeContext = async () => {
      throw Object.assign(new Error("connection terminated"), { name: "PostgresError" });
    };
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    for (let i = 0; i < 10; i++) {
      advance(10 * MIN);
      await s.recoverJobs(b.id);
    }
    const [job] = await s.jobs(b.id);
    expect(job).toMatchObject({ status: "failed", failureCategory: "job_step_exhausted" });
    expect(job.steps[1]).toMatchObject({ step: "save_reading", status: "failed", attempt: 5, maxAttempts: 5 });
    repo.beforeContext = null;
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction!.error).toMatch(/interrupted and could not be completed/);
    expect(view.canRetryExtraction).toBe(true);
  });
});

describe("review fixes (D-117)", () => {
  it("a read cut off mid-request is re-read as soon as its step lease runs out, not refused by the old reservation", async () => {
    const hold = gate();
    const { s, calls } = setup(async (n) => (n === 1 ? (await hold.opened, SLIP) : SLIP));
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    void (await s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(calls()).toBe(1));
    advance(LEASE + 1000); // the step lease (3 min) has run out; the first reservation's own lease (5 min) has not
    await s.recoverJobs(b.id);
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review"); // before the fix: "This document is already being read." as a failure
    expect(calls()).toBe(2);
    const db = JSON.parse(await readFile(path.join(dir, "db.json"), "utf8")) as { readingReservations: { status: string }[] };
    expect(db.readingReservations.map((r) => r.status).sort()).toEqual(["failed", "succeeded"]); // the interrupted one stays counted
    hold.open();
  });

  it("a step error is stored as its class and code only, never its message", async () => {
    const { s, repo } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    let once = true;
    repo.beforeContext = async () => {
      if (once) {
        once = false;
        throw Object.assign(new Error('duplicate key value violates "x" (retailer)=(Raju General Store)'), { name: "PostgresError", code: "23505" });
      }
    };
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const step = (await repo.listJobs(ANITA.orgId, b.id))[0].steps[1];
    expect(step).toMatchObject({ status: "pending", errorCategory: "step_error", errorMessage: "PostgresError (23505)" });
    expect(JSON.stringify(await repo.listJobs(ANITA.orgId, b.id))).not.toContain("Raju General Store)");
  });

  it("with jobs off, a status check resumes nothing and reads nothing", async () => {
    const { s, repo } = setup(async () => SLIP, { jobs: false });
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const spy = vi.spyOn(repo, "getBatch");
    expect(await s.recoverJobs(b.id)).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("concurrent and stale workers (D-117)", () => {
  it("many callers at once: every step runs exactly once", async () => {
    const { s, calls } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    const runs = await Promise.all([started.finish(), s.recoverJobs(b.id), s.recoverJobs(b.id), s.recoverJobs(b.id)]);
    expect(runs).toHaveLength(4);
    expect(calls()).toBe(1);
    const [job] = await s.jobs(b.id);
    expect(job.steps.map((x) => x.attempt)).toEqual([1, 1]);
    expect((await auditActions(s, b.id)).filter((a) => a === "document_understood")).toHaveLength(1);
  });

  it("a worker that stalls past its lease while saving: the next worker finishes; the stale one's writes are refused", async () => {
    const hold = gate();
    const { s, repo } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    let first = true;
    repo.beforeContext = async () => {
      if (first) {
        first = false;
        await hold.opened; // stalls (paused function), then resumes later
      }
    };
    const staleDone = started.finish();
    await vi.waitFor(async () => expect((await s.jobs(b.id))[0].steps.map((x) => x.status)).toEqual(["succeeded", "running"]));
    advance(LEASE + 1000);
    await s.recoverJobs(b.id); // a new worker takes the save over and completes it
    expect((await s.view(b.id)).batch.status).toBe("in_review");
    hold.open();
    await staleDone; // the stale worker resumes: its save is refused (document already saved), its step end too
    const [job] = await s.jobs(b.id);
    expect(job).toMatchObject({ status: "needs_review", steps: [{ attempt: 1, status: "succeeded" }, { attempt: 2, status: "succeeded" }] });
    expect((await auditActions(s, b.id)).filter((a) => a === "document_understood")).toHaveLength(1);
    expect((await s.view(b.id)).batch.revision).toBe(1); // saved once
  });

  it("a claim that was taken over cannot renew its lease or finish the step", async () => {
    const hold = gate();
    const { s, repo } = setup(async () => (await hold.opened, SLIP));
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await s.startReading(b.id, { allowPaid: true }); // the request ends before running the job (nothing claimed yet)
    const a = await repo.claimStep({ batchId: b.id }, "claim-a", clock, LEASE);
    expect(a).not.toBeNull();
    expect(await repo.claimStep({ batchId: b.id }, "claim-b", clock, LEASE)).toBeNull(); // held: nobody else gets it
    advance(LEASE + 1);
    const taken = await repo.claimStep({ batchId: b.id }, "claim-b", clock, LEASE);
    expect(taken?.step.attempt).toBe(2);
    expect(await repo.renewStepLease(a!.step.id, "claim-a", new Date(clock.getTime() + LEASE).toISOString())).toBe(false);
    expect(await repo.completeStep(a!.step.id, "claim-a", { status: "succeeded", output: {}, outputSchema: "x" }, clock)).toBe(false);
    const steps = (await repo.getJob(a!.job.id))!.steps;
    expect(steps[0]).toMatchObject({ status: "running", claimId: "claim-b", attempt: 2 });
    expect(steps[0].history.map((h) => h.outcome)).toEqual(["lease_expired", null]);
    hold.open();
  });

  it("the document claimed again after the job stopped: the old job is superseded and its late result is not saved", async () => {
    const hold = gate();
    const notes = (n: number) => ({ ...SLIP, document_notes: [`reading ${n}`] });
    const { s, calls } = setup(async (n) => (n === 1 ? (await hold.opened, notes(1)) : notes(2)));
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const oldDone = (await s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(calls()).toBe(1));
    advance(6 * MIN); // the document counts as stuck; a person presses Retry
    expect((await s.view(b.id)).canRetryExtraction).toBe(true);
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    hold.open();
    await oldDone;
    const jobs = await s.jobs(b.id);
    expect(jobs.map((j) => j.status)).toEqual(["needs_review", "superseded"]);
    expect((await s.view(b.id)).batch.review!.documentNotes).toEqual(["reading 2"]);
  });

  it("cancelling the document ends its job; the worker's result is not saved", async () => {
    const hold = gate();
    const { s } = setup(async () => (await hold.opened, SLIP));
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const done = (await s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect((await s.jobs(b.id))[0].steps[0].status).toBe("running"));
    await s.cancel(b.id);
    hold.open();
    await done;
    expect((await s.view(b.id)).batch.status).toBe("cancelled");
    expect((await s.jobs(b.id))[0].status).toBe("cancelled");
  });
});

describe("organisation isolation (D-117)", () => {
  it("another organisation cannot see, resume or list a document's jobs", async () => {
    const { s, other, repo } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    await expect(other.jobs(b.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.recoverJobs(b.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await repo.listJobs(OTHER_ORG.orgId, b.id)).toEqual([]);
    expect(await repo.listJobs(ANITA.orgId, b.id)).toHaveLength(1);
  });

  it("a job whose document is not in its organisation does nothing to it", async () => {
    const { s, repo } = setup(async () => SLIP);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await s.startReading(b.id, { allowPaid: true });
    const claimedStep = await repo.claimStep({ batchId: b.id }, "c1", clock, LEASE);
    // Tamper with the stored job's organisation (as a bug elsewhere might): the step refuses to touch the document.
    const before: Batch = (await repo.getBatch(b.id))!;
    const job = { ...claimedStep!.job, orgId: OTHER_ORG.orgId };
    const internals = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: { provider: "test-reader", model: null, demo: false, extract: async () => SLIP }, now: () => clock, documentJobs: true }) as unknown as {
      executeJobStep(c: unknown): Promise<{ status: string; errorCategory?: string }>;
    };
    const result = await internals.executeJobStep({ job, step: claimedStep!.step, claimId: "c1" });
    expect(result).toMatchObject({ status: "failed", errorCategory: "job_document_missing" });
    expect(await repo.getBatch(b.id)).toEqual(before);
  });
});
