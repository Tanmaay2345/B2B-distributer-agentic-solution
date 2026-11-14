import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import type { Extractor } from "../ports";
import { BatchService, DEFAULT_READING_LIMITS, QUEUE_MAX_WAIT_MS, isTemporaryRefusal, queueableAtStart } from "../service";
import { DEFAULT_JOB_TIMINGS } from "./runner";

/**
 * D-128 (orchestration harness, M1): with durable jobs, a reading over a TEMPORARY limit (too many at once, too many this
 * minute) waits its turn instead of being refused; it reserves when its turn comes, keeps its attempt, is never read
 * twice, and never waits for ever. Daily caps still refuse at once. Local repository; PostgreSQL in queue-postgres.test.ts.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const slip = (n: number): ExtractionOutput => ({ is_sales_document: true, retailer_groups: [{ retailer_name: f(`Store ${n}`), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi 70g"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] });
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "queue-"));
  clock = new Date("2026-11-14T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** One reading at a time for the whole service; generous otherwise. `perDay` lowers the daily cap. */
function setup(opts: { concurrent?: number; perDay?: number; perMinute?: number; jobs?: boolean } = {}) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const reads: number[] = [];
  const gates = new Map<number, () => void>();
  let n = 0;
  const extractor: Extractor = {
    provider: "test-paid-reader", // counts as external: readings take reservations under the limits
    model: "t-1",
    demo: false,
    extract: async () => {
      const mine = ++n;
      reads.push(mine);
      await new Promise<void>((r) => gates.set(mine, r));
      return slip(mine);
    },
  };
  const concurrent = opts.concurrent ?? 1;
  const perDay = opts.perDay ?? 500;
  const perMinute = opts.perMinute ?? 100;
  const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay, perMinute, concurrent }, organisation: { perDay, perMinute: 100, concurrent }, user: { perDay, perMinute: 100 }, document: { perDay: 10 } };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, random: () => 0, sleep: async () => {}, documentJobs: opts.jobs ?? true, readingLimits, orgLimits: { readingsPerDay: perDay } });
  return { repo, s: service.forActor(ANITA), reads, release: (i: number) => gates.get(i)?.() };
}
const kinds = async (s: ReturnType<typeof setup>["s"], id: string) => (await s.view(id)).progress.map((e) => e.kind);

describe("queueing readings over a temporary limit (D-128)", () => {
  it("three uploads, one reading slot: the others wait (not refused), each is read once, in turn, and keeps its attempt", async () => {
    const { s, reads, release, repo } = setup({ concurrent: 1 });
    const ids: string[] = [];
    const finishing: Promise<unknown>[] = [];
    for (const n of [1, 2, 3]) {
      const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
      const started = await s.startReading(b.id, { allowPaid: true }); // never RATE_LIMITED: queued instead
      expect(started.batch.status).toBe("extracting");
      finishing.push(started.finish());
      ids.push(b.id);
    }
    await vi.waitFor(() => expect(reads).toEqual([1]));
    expect(await kinds(s, ids[1])).toEqual(["received", "reading_queued"]);
    expect((await s.jobs(ids[1]))[0]).toMatchObject({ status: "queued" });
    // The first finishes; the next one's turn comes when it is due and someone (a check, the scheduler) runs it.
    release(1);
    await finishing[0];
    expect((await s.view(ids[0])).batch.status).toBe("in_review");
    advance(6_000);
    void s.recoverJobs(ids[1]);
    void s.recoverJobs(ids[2]); // the third tries at the same time: still only one slot
    await vi.waitFor(() => expect(reads).toEqual([1, 2]));
    release(2);
    await vi.waitFor(async () => expect((await s.view(ids[1])).batch.status).toBe("in_review"));
    for (let i = 0; i < 5 && (await s.view(ids[2])).batch.status === "extracting"; i++) {
      advance(61_000);
      void s.recoverJobs(ids[2]);
      await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
      if (reads.includes(3)) release(3);
      await new Promise((r) => setTimeout(r, 20));
    }
    await vi.waitFor(async () => expect((await s.view(ids[2])).batch.status).toBe("in_review"));
    expect(reads).toEqual([1, 2, 3]); // each read exactly once, in upload order
    for (const id of ids) {
      const [job] = await s.jobs(id);
      expect(job.status).toBe("needs_review");
      expect(job.steps.find((x) => x.step === "read_document")).toMatchObject({ status: "succeeded", attempt: 1 }); // waits gave their attempt back
    }
    const third = (await s.view(ids[2])).progress;
    expect(third.map((e) => e.kind)).toEqual(["received", "reading_queued", "reading_started", "document_read", "saving", "saved"]);
    expect(third.some((e) => e.kind === "step_retrying")).toBe(false); // waiting is not a retry
    expect(await repo.claimStep({}, "late", clock, 60_000)).toBeNull();
  });

  it("a reading never waits for ever: after the queue's limit it ends as refused, with the reason, and can be retried", async () => {
    const { s, reads } = setup({ concurrent: 0 }); // no slot ever frees
    const second = await s.upload({ bytes: PNG(2), originalName: "slip-2.png" });
    await (await s.startReading(second.id, { allowPaid: true })).finish();
    for (let t = 0; t <= QUEUE_MAX_WAIT_MS; t += 5 * 60_000) {
      advance(5 * 60_000);
      await s.recoverJobs(second.id);
      if ((await s.view(second.id)).batch.status !== "extracting") break;
    }
    const view = await s.view(second.id);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.extraction!.error).toMatch(/waited \d+ minutes/);
    expect(view.canRetryExtraction).toBe(true);
    expect(reads).toEqual([]); // never sent to the reader
    expect(view.progress.map((e) => e.kind)).toEqual(["received", "reading_queued", "failed"]);
  });

  it("a daily cap is not a queue: refused at once, with nothing claimed or waiting", async () => {
    const { s } = setup({ concurrent: 5, perDay: 1 });
    const a = await s.upload({ bytes: PNG(1), originalName: "a.png" });
    void (await s.startReading(a.id, { allowPaid: true })).finish();
    const b = await s.upload({ bytes: PNG(2), originalName: "b.png" });
    await expect(s.startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect((await s.view(b.id)).batch.status).toBe("uploaded");
    expect(await s.jobs(b.id)).toEqual([]);
  });

  it("without durable jobs nothing changes: a reading over the limit is refused as before", async () => {
    const { s, reads } = setup({ concurrent: 1, jobs: false });
    const a = await s.upload({ bytes: PNG(1), originalName: "a.png" });
    void (await s.startReading(a.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(reads).toEqual([1]));
    const b = await s.upload({ bytes: PNG(2), originalName: "b.png" });
    await expect(s.startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});

describe("review fixes (D-128)", () => {
  it("a queued reading that dies mid-read: its own reservation is given back, so the retry reads at once, not after its lease", async () => {
    const { s, reads, release } = setup({ concurrent: 1 });
    const a = await s.upload({ bytes: PNG(1), originalName: "a.png" });
    const aDone = (await s.startReading(a.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(reads).toEqual([1]));
    const b = await s.upload({ bytes: PNG(2), originalName: "b.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish(); // queued
    release(1);
    await aDone;
    advance(6_000);
    void s.recoverJobs(b.id); // b's turn: it reserves the slot and starts reading — then that worker dies (never released)
    await vi.waitFor(() => expect(reads).toEqual([1, 2]));
    // Past the step's lease (3 min) but well before the dead attempt's reservation lease (5 min) would free the slot.
    advance(DEFAULT_JOB_TIMINGS.leaseMs + 1_000);
    void s.recoverJobs(b.id);
    await vi.waitFor(() => expect(reads).toEqual([1, 2, 3])); // read again at once: the dead attempt's reservation was settled
    release(3);
    await vi.waitFor(async () => expect((await s.view(b.id)).batch.status).toBe("in_review"));
    expect((await s.jobs(b.id))[0].steps.find((x) => x.step === "read_document")).toMatchObject({ attempt: 2, status: "succeeded" });
  });

  it("a per-minute limit: the queued reading waits for the window, not a fixed few seconds", async () => {
    const { s, reads, release } = setup({ concurrent: 5, perMinute: 1 });
    const a = await s.upload({ bytes: PNG(1), originalName: "a.png" });
    void (await s.startReading(a.id, { allowPaid: true })).finish();
    await vi.waitFor(() => expect(reads).toEqual([1]));
    release(1);
    const b = await s.upload({ bytes: PNG(2), originalName: "b.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const due = Date.parse((await s.jobs(b.id))[0].steps[0].nextRunAt!) - clock.getTime();
    expect(due).toBeGreaterThan(50_000);
    expect(due).toBeLessThanOrEqual(60_000);
  });

  it("what queues: concurrency and per-minute limits; never a daily or token cap; at the start, never the document's own limit", () => {
    const d = (scope: string, window: string) => ({ ok: false as const, scope, window, retryAt: null }) as Parameters<typeof isTemporaryRefusal>[0];
    expect([d("global", "concurrent"), d("organisation", "minute"), d("provider", "minute")].every(isTemporaryRefusal)).toBe(true);
    expect([d("global", "day"), d("provider", "tokens"), d("organisation", "day")].some(isTemporaryRefusal)).toBe(false);
    expect(queueableAtStart(d("document", "concurrent"))).toBe(false); // "already being read", as before
    expect(queueableAtStart(d("organisation", "concurrent"))).toBe(true);
  });
});
