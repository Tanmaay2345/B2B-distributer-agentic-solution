import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JOB_POLICY_VERSION, newStep, type DocumentJob } from "@/domain/jobs";
import type { Extractor } from "../ports";
import { BatchService, DEFAULT_READING_LIMITS } from "../service";
import { DEFAULT_JOB_TIMINGS, JobRunner } from "../jobs/runner";
import { forceRace } from "../jobs/race-gates";
import { LocalDocumentStorage } from "./local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./pg-test-db";
import { PostgresRepository } from "./postgres";

/**
 * D-117 on the real PostgreSQL schema (the migration applied by the test setup). Separate repositories have separate
 * connection pools, the way separate serverless instances do: nothing here can pass through an in-process lock.
 */
const hasPostgres = (() => {
  try {
    return Boolean(pgAdminUrl());
  } catch {
    return false;
  }
})();

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi Masala 70g"), quantity: f("40"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n & 255, n >> 8]);
const LEASE = DEFAULT_JOB_TIMINGS.leaseMs;
/**
 * The provider's limits are counted per minute and per day across this file's tests (one shared database), including
 * calls made at other tests' simulated dates; wide here so no test depends on the order the others ran in.
 */
const WIDE_PROVIDER = { perDay: 5000, perMinute: 5000, tokensPerDay: 1_000_000_000 };

describe.skipIf(!hasPostgres)("document jobs on PostgreSQL (D-117)", () => {
  let db: TestDatabase;
  let dir: string;
  let a: { orgId: string; userId: string };
  let b: { orgId: string; userId: string };
  let n = 0;
  let clock: Date;
  const pools: PostgresRepository[] = [];
  const pool = () => {
    const r = PostgresRepository.connect(db.url);
    pools.push(r);
    return r;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(path.join(tmpdir(), "jobs-pg-"));
    a = await db.addAccount("Distributor A");
    b = await db.addAccount("Distributor B");
  });
  afterAll(async () => {
    for (const r of pools) await r.close();
    await db?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    clock = new Date("2026-11-13T09:00:00.000Z");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  const service = (repo: PostgresRepository, read: () => Promise<ExtractionOutput>) => {
    const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: read };
    // Wider concurrency and rate limits than Production's, so several documents can wait at once in one test organisation.
    const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 100, concurrent: 50 }, organisation: { perDay: 500, perMinute: 100, concurrent: 50 }, user: { perDay: 500, perMinute: 100 }, provider: WIDE_PROVIDER };
    return new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, readingLimits });
  };
  /** A stored document with a job whose first step is due, written directly (no reading). */
  const jobWithDueStep = async (repo: PostgresRepository, org = a) => {
    const s = service(repo, async () => SLIP).forActor(org);
    const batch = await s.upload({ bytes: PNG(++n), originalName: `slip-${n}.png` });
    const job: DocumentJob = { id: randomUUID(), orgId: org.orgId, batchId: batch.id, status: "queued", failureCategory: null, batchClaimId: randomUUID(), createdBy: org.userId, runnerScope: "default", path: "primary", createdAt: clock.toISOString(), updatedAt: clock.toISOString(), quotaContext: { demo: false, userId: org.userId, clientKey: `user:${org.userId}`, networkKey: null }, policyVersion: JOB_POLICY_VERSION };
    const step = newStep(job.id, org.orgId, "read_document", 1, randomUUID(), clock);
    expect(await repo.createJob(job, step)).toEqual({ ok: true });
    return { batch, job, step };
  };

  it("D-121 step graph: fan-out steps run side by side; a step waits for every step it depends on; the path switch is stored", async () => {
    const repo = pool();
    const { batch } = await jobWithDueStep(repo);
    const read = (await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
    const [identify, recognise] = [newStep(read.job.id, a.orgId, "identify_retailer", 2, randomUUID(), clock, {}, { stepKey: "g1" }), newStep(read.job.id, a.orgId, "recognise_products", 2, randomUUID(), clock, {}, { stepKey: "g1" })];
    const consolidate = newStep(read.job.id, a.orgId, "consolidate", 3, randomUUID(), clock, {}, { dependsOn: [identify.id, recognise.id] });
    expect(await repo.completeStep(read.step.id, read.claimId, { status: "succeeded", output: {}, outputSchema: "x", next: [identify, recognise, consolidate], job: { path: "fallback" } }, clock)).toBe(true);
    // Two different servers each take one of the independent steps while the other is still running.
    const first = (await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
    const second = (await pool().claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
    expect(new Set([first.step.step, second.step.step])).toEqual(new Set(["identify_retailer", "recognise_products"]));
    expect(await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE)).toBeNull(); // consolidate waits
    expect(await repo.completeStep(first.step.id, first.claimId, { status: "succeeded", output: {}, outputSchema: "x" }, clock)).toBe(true);
    expect(await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE)).toBeNull(); // still one to go
    expect(await repo.completeStep(second.step.id, second.claimId, { status: "succeeded", output: {}, outputSchema: "x" }, clock)).toBe(true);
    const last = (await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
    expect(last.step).toMatchObject({ step: "consolidate", dependsOn: [identify.id, recognise.id] });
    expect(last.job.path).toBe("fallback");
    const stored = (await repo.getJob(read.job.id))!;
    expect(stored.steps.filter((x) => x.stepKey === "g1").map((x) => x.step).sort()).toEqual(["identify_retailer", "recognise_products"]);
    // A second identify step for the same section is refused by the database, and nothing of that completion is written.
    const dup = newStep(read.job.id, a.orgId, "identify_retailer", 4, randomUUID(), clock, {}, { stepKey: "g1" });
    await expect(repo.completeStep(last.step.id, last.claimId, { status: "succeeded", output: {}, outputSchema: "x", next: dup }, clock)).rejects.toThrow();
    expect((await repo.getJob(read.job.id))!.steps.find((x) => x.id === last.step.id)!.status).toBe("running");
  });

  it("two servers claiming the same step at the same moment: exactly one gets it, every time", async () => {
    const one = pool();
    const two = pool();
    for (let round = 0; round < 15; round++) {
      const { batch } = await jobWithDueStep(one);
      const claims = await Promise.all([one.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE), two.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE), one.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    }
  });

  it("an expired lease is taken over with a new claim; the old claim can neither renew nor finish", async () => {
    const repo = pool();
    const { batch } = await jobWithDueStep(repo);
    const first = (await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
    expect(await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE)).toBeNull();
    const later = new Date(clock.getTime() + LEASE + 1);
    const second = (await pool().claimStep({ batchId: batch.id }, randomUUID(), later, LEASE))!;
    expect(second.step.attempt).toBe(2);
    expect(await repo.renewStepLease(first.step.id, first.claimId, later.toISOString())).toBe(false);
    expect(await repo.completeStep(first.step.id, first.claimId, { status: "succeeded", output: { stale: true }, outputSchema: "x" }, later)).toBe(false);
    expect(await repo.completeStep(second.step.id, second.claimId, { status: "succeeded", output: { ok: true }, outputSchema: "x", job: { status: "needs_review" } }, later)).toBe(true);
    const stored = (await repo.getJob(first.job.id))!;
    expect(stored.job.status).toBe("needs_review");
    expect(stored.steps[0]).toMatchObject({ status: "succeeded", output: { ok: true }, claimId: null, attempt: 2 });
    expect(stored.steps[0].history.map((h) => h.outcome)).toEqual(["lease_expired", "succeeded"]);
    expect(await repo.claimStep({ batchId: batch.id }, randomUUID(), later, LEASE)).toBeNull(); // a finished step is never handed out again
  });

  it("one active job per document, also when two servers create one at once; superseding is atomic", async () => {
    const one = pool();
    const two = pool();
    const { batch, job } = await jobWithDueStep(one);
    const another = (id = randomUUID()): [DocumentJob, ReturnType<typeof newStep>] => {
      const j = { ...job, id, batchClaimId: randomUUID() };
      return [j, newStep(j.id, j.orgId, "read_document", 1, randomUUID(), clock)];
    };
    const [x, y] = await Promise.all([one.createJob(...another()), two.createJob(...another())]);
    expect([x, y]).toEqual([{ ok: false, reason: "active", activeJobId: job.id }, { ok: false, reason: "active", activeJobId: job.id }]);
    const [next, step] = another();
    expect(await two.createJob(next, step, job.id)).toEqual({ ok: true });
    const jobs = await one.listJobs(a.orgId, batch.id);
    const byId = Object.fromEntries(jobs.map((j) => [j.job.id, j]));
    expect(byId[next.id].job.status).toBe("queued");
    expect(byId[job.id].job.status).toBe("superseded");
    expect(byId[job.id].steps[0].status).toBe("cancelled"); // its unfinished step can no longer be claimed or finished
  });

  it("jobs are listed only within their organisation; both tables have row-level security", async () => {
    const repo = pool();
    const { batch } = await jobWithDueStep(repo, a);
    expect(await repo.listJobs(b.orgId, batch.id)).toEqual([]);
    expect(await repo.listJobs(a.orgId, batch.id)).toHaveLength(1);
    const rls = await db.sql`select relname, relrowsecurity from pg_class where relname in ('document_jobs', 'document_job_steps') order by relname`;
    expect(rls.map((r) => [r.relname, r.relrowsecurity])).toEqual([["document_job_steps", true], ["document_jobs", true]]);
    const writable = await db.sql`select has_table_privilege('authenticated', 'public.document_jobs', 'insert') as i, has_table_privilege('anon', 'public.document_job_steps', 'select') as s`;
    expect(writable[0]).toEqual({ i: false, s: false });
  });

  it("finishing a step while another request ends the job, many times at once: never a deadlock, always one winner", async () => {
    const one = pool();
    const two = pool();
    const three = pool();
    for (let round = 0; round < 20; round++) {
      const { batch, job } = await jobWithDueStep(one);
      const claim = (await one.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
      const [finished, ended, again] = await Promise.all([
        two.completeStep(claim.step.id, claim.claimId, { status: "succeeded", output: {}, outputSchema: "x", job: { status: "needs_review" } }, clock),
        three.endJob(job.id, "superseded", clock),
        one.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE),
      ]);
      expect(again).toBeNull();
      expect([finished, ended].filter(Boolean)).toHaveLength(1);
      const stored = (await one.getJob(job.id))!;
      if (finished) expect(stored).toMatchObject({ job: { status: "needs_review" }, steps: [{ status: "succeeded" }] });
      else expect(stored).toMatchObject({ job: { status: "superseded" }, steps: [{ status: "cancelled" }] });
    }
  });

  it("three servers ticking at once over five waiting documents (D-118): each read once, saved once, runs recorded", async () => {
    let reads = 0;
    const read = async () => (reads++, SLIP);
    const ids: string[] = [];
    const uploader = service(pool(), read).forActor(a);
    for (let i = 0; i < 5; i++) {
      const doc = await uploader.upload({ bytes: PNG(++n), originalName: `wait-${n}.png` });
      await uploader.startReading(doc.id, { allowPaid: true }); // the request ends before running the job
      ids.push(doc.id);
    }
    const mine = new Set<string>();
    for (const id of ids) for (const { job } of await db.repo.listJobs(a.orgId, id)) mine.add(job.id);
    const servers = [service(pool(), read), service(pool(), read), service(pool(), read)];
    const ticks = await Promise.all([...servers, ...servers].map((svc) => svc.dispatchJobs("scheduler")));
    // Steps of these five documents (earlier tests in this file leave a few hand-made jobs that ticks also pick up).
    const ours = () => ticks.flatMap((t) => t.steps).filter((st) => mine.has(st.jobId));
    // Each tick stops at its own limit; more ticks finish whatever is left, as the next minutes would.
    for (let i = 0; i < 3 && ours().length < 10; i++) ticks.push(...(await Promise.all(servers.map((svc) => svc.dispatchJobs("scheduler")))));
    expect(ours()).toHaveLength(10);
    expect(new Set(ours().map((st) => `${st.jobId}:${st.step}`)).size).toBe(10); // no step twice
    expect(ours().every((st) => st.attempt === 1 && st.outcome === "succeeded")).toBe(true);
    expect(reads).toBe(5);
    for (const id of ids) {
      expect((await uploader.view(id)).batch.status).toBe("in_review");
      const [{ n: understood }] = await db.sql`select count(*)::int as n from audit_events where batch_id = ${id}::uuid and action = 'document_understood'`;
      expect(understood).toBe(1);
    }
    const [{ n: recorded }] = await db.sql`select count(*)::int as n from job_runner_ticks`;
    expect(recorded).toBe(ticks.length);
  });

  it("D-128 queue: six documents from two distributors, two reading slots, three servers: none refused, at most two read at once, each read once", async () => {
    let active = 0;
    let most = 0;
    let reads = 0;
    const read = async () => {
      reads++;
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 40)); // long enough for the servers' runs to overlap
      active--;
      return SLIP;
    };
    const limited = (repo: PostgresRepository) => {
      const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: read };
      const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 100, concurrent: 2 }, organisation: { perDay: 500, perMinute: 100, concurrent: 2 }, user: { perDay: 500, perMinute: 100 }, provider: WIDE_PROVIDER };
      return new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, random: () => 0, sleep: async () => {}, documentJobs: true, readingLimits });
    };
    const ids: { org: typeof a; id: string }[] = [];
    for (const org of [a, b, a, b, a, b]) {
      const s = limited(pool()).forActor(org);
      const doc = await s.upload({ bytes: PNG(++n), originalName: `queue-${n}.png` });
      const started = await s.startReading(doc.id, { allowPaid: true }); // never refused: over the limit, it waits
      expect(started.batch.status).toBe("extracting");
      ids.push({ org, id: doc.id });
    }
    const queuedAtStart = (await Promise.all(ids.map(async ({ org, id }) => (await limited(pool()).forActor(org).view(id)).progress.some((e) => e.kind === "reading_queued")))).filter(Boolean).length;
    expect(queuedAtStart).toBe(4); // two took the slots at once, four wait
    const servers = [limited(pool()), limited(pool()), limited(pool())];
    for (let round = 0; round < 12; round++) {
      await Promise.all(servers.map((svc) => svc.dispatchJobs("scheduler")));
      const open = await Promise.all(ids.map(async ({ org, id }) => (await servers[0].forActor(org).view(id)).batch.status === "extracting"));
      if (!open.some(Boolean)) break;
      clock = new Date(clock.getTime() + 6_000); // the queue's next try
    }
    expect(reads).toBe(6);
    expect(most).toBeLessThanOrEqual(2);
    for (const { org, id } of ids) {
      const s = servers[0].forActor(org);
      expect((await s.view(id)).batch.status).toBe("in_review");
      const [job] = await s.jobs(id);
      expect(job.steps.find((x) => x.step === "read_document")).toMatchObject({ status: "succeeded", attempt: 1 });
      const [{ n: understood }] = await db.sql`select count(*)::int as n from audit_events where batch_id = ${id}::uuid and action = 'document_understood'`;
      expect(understood).toBe(1);
      // Each distributor's jobs are its own.
      const [{ org_id }] = await db.sql`select org_id from document_jobs where batch_id = ${id}::uuid`;
      expect(org_id).toBe(org.orgId);
    }
  });

  it("D-129: one tick reads in parallel on PostgreSQL; waiting jobs go back to queued; the queue statistics query works on the real schema", async () => {
    clock = new Date("2026-11-11T09:00:00.000Z"); // two days before this file's other tests: the per-minute limits of the other tests (shared database) stay untouched
    let active = 0;
    let most = 0;
    const read = async () => {
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 60));
      active--;
      return SLIP;
    };
    const make = (repo: PostgresRepository, concurrent: number) => {
      const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: read };
      const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 100, concurrent }, organisation: { perDay: 500, perMinute: 100, concurrent }, user: { perDay: 500, perMinute: 100 }, provider: WIDE_PROVIDER };
      return new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, random: () => 0, sleep: async () => {}, documentJobs: true, readingLimits, jobScope: "d129-parallel", dispatchLimits: { parallel: 4, maxSteps: 8 } });
    };
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const doc = await make(pool(), 50).forActor(a).upload({ bytes: PNG(++n), originalName: `par-${n}.png` });
      await make(pool(), 50).forActor(a).startReading(doc.id, { allowPaid: true });
      ids.push(doc.id);
    }
    const server = make(pool(), 50);
    await server.dispatchJobs("scheduler");
    expect(most).toBeGreaterThanOrEqual(2); // measured on PostgreSQL: more than one reading at once within one tick
    for (const id of ids) expect((await server.forActor(a).view(id)).batch.status).toBe("in_review");
    // A job that only waits its turn is queued again, and counted as such.
    const blocked = make(pool(), 0);
    const doc = await blocked.forActor(b).upload({ bytes: PNG(++n), originalName: `wait-${n}.png` });
    await blocked.forActor(b).startReading(doc.id, { allowPaid: true });
    clock = new Date(clock.getTime() + 6_000);
    await blocked.dispatchJobs("scheduler");
    const [{ status }] = await db.sql`select status from document_jobs where batch_id = ${doc.id}::uuid`;
    expect(status).toBe("queued");
    const health = await blocked.schedulerHealth();
    expect(health).toMatchObject({ queuedJobs: 1, dueSteps: 0 });
    expect(health.oldestQueuedAt).not.toBeNull();
    // Leave nothing due for the other tests of this file (some claim any due step).
    const [{ id: jobId }] = await db.sql`select id from document_jobs where batch_id = ${doc.id}::uuid`;
    await pool().endJob(jobId, "cancelled", clock);
  });

  it("D-131: Gemini's reading through the whole graph on PostgreSQL, two servers dispatching: every step once, one save", async () => {
    clock = new Date("2026-11-10T09:00:00.000Z"); // its own day: other tests' per-minute counts stay untouched
    let reads = 0;
    const three = { ...SLIP, retailer_groups: [SLIP.retailer_groups[0], { ...SLIP.retailer_groups[0], retailer_name: f("Patel Kirana") }, { ...SLIP.retailer_groups[0], retailer_name: f("Sharma Stores") }] };
    const make = (repo: PostgresRepository) => {
      const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: async () => (reads++, three) };
      // Wide limits, the provider's too: this file's tests share one database, and their calls count in every window.
      const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 100, concurrent: 50 }, organisation: { perDay: 500, perMinute: 100, concurrent: 50 }, user: { perDay: 500, perMinute: 100 }, provider: { perDay: 5000, perMinute: 5000, tokensPerDay: 1_000_000_000 } };
      return new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, readingLimits, sectionChecks: "all", jobScope: "d131-graph", dispatchLimits: { parallel: 4, maxSteps: 8 } });
    };
    const s = make(pool()).forActor(a);
    const doc = await s.upload({ bytes: PNG(++n), originalName: `graph-${n}.png` });
    await s.startReading(doc.id, { allowPaid: true });
    const servers = [make(pool()), make(pool())];
    for (let i = 0; i < 6 && (await s.view(doc.id)).batch.status === "extracting"; i++) await Promise.all(servers.map((svc) => svc.dispatchJobs("scheduler")));
    expect((await s.view(doc.id)).batch.status).toBe("in_review");
    expect(reads).toBe(1);
    const steps = await db.sql`select s.step, s.step_key, s.status, s.attempt from document_job_steps s join document_jobs j on j.id = s.job_id where j.batch_id = ${doc.id}::uuid`;
    expect(steps).toHaveLength(9); // read, 3 × 2 checks, consolidate, save
    expect(steps.every((r) => r.status === "succeeded" && r.attempt === 1)).toBe(true);
    expect(new Set(steps.map((r) => `${r.step}:${r.step_key}`)).size).toBe(9);
    const [{ n: understood }] = await db.sql`select count(*)::int as n from audit_events where batch_id = ${doc.id}::uuid and action = 'document_understood'`;
    expect(understood).toBe(1);
  });

  it("D-132: the save transaction fails part-way (at its audit event): nothing of it is kept; the retry saves once", async () => {
    clock = new Date("2026-11-09T09:00:00.000Z"); // its own day (shared database)
    // Test-only: make inserting this reading's 'document_understood' audit event fail, inside the save's transaction.
    await db.sql.unsafe(`create table if not exists test_fail_save (batch_id uuid primary key)`);
    await db.sql.unsafe(`create or replace function test_fail_save_fn() returns trigger language plpgsql as $$ begin
      if new.action = 'document_understood' and exists (select 1 from test_fail_save where batch_id = new.batch_id) then raise exception 'simulated failure inside the save'; end if;
      return new; end $$`);
    await db.sql.unsafe(`drop trigger if exists test_fail_save_trg on audit_events`);
    await db.sql.unsafe(`create trigger test_fail_save_trg before insert on audit_events for each row execute function test_fail_save_fn()`);
    try {
      let reads = 0;
      const make = (repo: PostgresRepository) => {
        const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: async () => (reads++, SLIP) };
        const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 100, concurrent: 50 }, organisation: { perDay: 500, perMinute: 100, concurrent: 50 }, user: { perDay: 500, perMinute: 100 }, provider: { perDay: 5000, perMinute: 5000, tokensPerDay: 1_000_000_000 } };
        return new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, readingLimits, jobScope: "d132-tx" });
      };
      const s = make(pool()).forActor(a);
      const doc = await s.upload({ bytes: PNG(++n), originalName: `tx-${n}.png` });
      await db.sql`insert into test_fail_save (batch_id) values (${doc.id}::uuid)`;
      const before = (await s.view(doc.id)).batch;
      await (await s.startReading(doc.id, { allowPaid: true })).finish();
      // Nothing of the failed save is kept: the document still being read, no extraction record, no audit event of it.
      const mid = await s.view(doc.id);
      expect(mid.batch.status).toBe("extracting");
      expect(mid.batch.review).toBeFalsy();
      expect(mid.batch.revision).toBeGreaterThanOrEqual(before.revision);
      const [{ n: extractions }] = await db.sql`select count(*)::int as n from extractions where batch_id = ${doc.id}::uuid`;
      expect(extractions).toBe(0);
      const [{ n: understoodMid }] = await db.sql`select count(*)::int as n from audit_events where batch_id = ${doc.id}::uuid and action = 'document_understood'`;
      expect(understoodMid).toBe(0);
      const [save] = (await s.jobs(doc.id))[0].steps.filter((x) => x.step === "save_reading");
      expect(save).toMatchObject({ status: "pending", errorCategory: "step_error" });
      // The trouble passes; the retry saves the stored reading once (it is not read again).
      await db.sql`delete from test_fail_save where batch_id = ${doc.id}::uuid`;
      clock = new Date(clock.getTime() + 60_000);
      await make(pool()).dispatchJobs("scheduler");
      expect((await s.view(doc.id)).batch.status).toBe("in_review");
      expect(reads).toBe(1);
      const [{ n: after }] = await db.sql`select count(*)::int as n from extractions where batch_id = ${doc.id}::uuid`;
      expect(after).toBe(1);
      const [{ n: understood }] = await db.sql`select count(*)::int as n from audit_events where batch_id = ${doc.id}::uuid and action = 'document_understood'`;
      expect(understood).toBe(1);
    } finally {
      await db.sql.unsafe(`drop trigger if exists test_fail_save_trg on audit_events`);
      await db.sql.unsafe(`drop function if exists test_fail_save_fn()`);
      await db.sql.unsafe(`drop table if exists test_fail_save`);
    }
  });

  it("D-133: metrics from PostgreSQL — this deployment's recent jobs only, with their steps", async () => {
    clock = new Date("2026-11-08T09:00:00.000Z"); // its own day (shared database)
    const make = (repo: PostgresRepository, scope: string) => {
      const extractor: Extractor = { provider: "test-reader", model: "t-1", demo: false, extract: async () => SLIP };
      const readingLimits = { ...DEFAULT_READING_LIMITS, global: { perDay: 500, perMinute: 100, concurrent: 50 }, organisation: { perDay: 500, perMinute: 100, concurrent: 50 }, user: { perDay: 500, perMinute: 100 }, provider: { perDay: 5000, perMinute: 5000, tokensPerDay: 1_000_000_000 } };
      return new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, readingLimits, jobScope: scope });
    };
    const mine = make(pool(), "d133-metrics");
    for (let i = 0; i < 2; i++) {
      const doc = await mine.forActor(a).upload({ bytes: PNG(++n), originalName: `m-${n}.png` });
      await (await mine.forActor(a).startReading(doc.id, { allowPaid: true })).finish();
    }
    const m = await mine.jobMetrics();
    expect(m.jobs).toMatchObject({ total: 2, byStatus: { needs_review: 2 } });
    expect(m.steps.read_document).toMatchObject({ attempts: 2, succeeded: 2 });
    expect(m.steps.save_reading).toMatchObject({ attempts: 2, succeeded: 2 });
    expect((await make(pool(), "d133-other").jobMetrics()).jobs.total).toBe(0); // another deployment's jobs are not counted
  });

  it("D-134: a step that finishes while a claim is in flight — its next step is claimed in the same run (forced interleaving, PostgreSQL)", async () => {
    const repo = pool();
    const { job } = await jobWithDueStep(repo);
    const race = forceRace(repo);
    const ran: string[] = [];
    const runner = new JobRunner(
      repo,
      {
        executeStep: async ({ step }) => {
          ran.push(step.step);
          if (step.step === "read_document") {
            await race.queried; // the in-flight claim has looked before this step's completion commits the save
            return { status: "succeeded", output: { result: null, failure: { message: "x", category: "unknown" }, attempts: [], providerCalled: false, reservationId: null }, outputSchema: "read-outcome@1", next: newStep(job.id, a.orgId, "save_reading", 2, randomUUID(), clock, { fromStepId: step.id }) };
          }
          return { status: "succeeded", output: { documentStatus: "in_review" }, outputSchema: "job-end@1", job: { status: "needs_review" } };
        },
        abandon: async () => {},
      },
      { now: () => clock, newId: () => randomUUID() },
      DEFAULT_JOB_TIMINGS,
    );
    expect(await runner.runJob(job.id)).toBe(2);
    expect(ran).toEqual(["read_document", "save_reading"]);
    const stored = (await repo.getJob(job.id))!;
    expect(stored.job.status).toBe("needs_review");
    expect(stored.steps.map((x) => [x.step, x.status, x.attempt])).toEqual([["read_document", "succeeded", 1], ["save_reading", "succeeded", 1]]);
  });

  it("D-134: two runners on separate connections work the same job at once, one of them forced into the race: every step runs exactly once", async () => {
    const setupRepo = pool();
    const plain = pool(); // the other runner's own connections, reused across rounds
    for (let round = 0; round < 3; round++) {
      const { job } = await jobWithDueStep(setupRepo);
      const ran: string[] = [];
      const make = (repo: PostgresRepository, race?: { queried: Promise<void> }) =>
        new JobRunner(
          repo,
          {
            executeStep: async ({ step }) => {
              ran.push(step.step);
              if (step.step === "read_document") {
                if (race) await Promise.race([race.queried, new Promise((r) => setTimeout(r, 50))]);
                return { status: "succeeded", output: { result: null, failure: { message: "x", category: "unknown" }, attempts: [], providerCalled: false, reservationId: null }, outputSchema: "read-outcome@1", next: newStep(job.id, a.orgId, "save_reading", 2, randomUUID(), clock, { fromStepId: step.id }) };
              }
              return { status: "succeeded", output: { documentStatus: "in_review" }, outputSchema: "job-end@1", job: { status: "needs_review" } };
            },
            abandon: async () => {},
          },
          { now: () => clock, newId: () => randomUUID() },
          DEFAULT_JOB_TIMINGS,
        );
      const raced = pool(); // a fresh repository object per round: the gates are single-use
      const race = forceRace(raced);
      await Promise.all([make(raced, race).runJob(job.id), make(plain).runJob(job.id)]);
      expect(ran.sort()).toEqual(["read_document", "save_reading"]); // each step once across both runners
      const stored = (await setupRepo.getJob(job.id))!;
      expect(stored.job.status).toBe("needs_review");
      expect(stored.steps.every((x) => x.status === "succeeded" && x.attempt === 1)).toBe(true);
    }
  });

  it("end to end: a request stops while saving; another server resumes it; one read, one save, the review as before", async () => {
    let reads = 0;
    const read = async () => (reads++, SLIP);
    const first = service(pool(), read).forActor(a);
    const batch = await first.upload({ bytes: PNG(++n), originalName: `slip-${n}.png` });
    const started = await first.startReading(batch.id, { allowPaid: true });
    // The first server runs only the read step and dies before saving (simulated: the job's save step is left claimed).
    const repo = pool();
    const svcInternals = service(repo, read) as unknown as { runner: { recover(f: { batchId: string }): Promise<number> } };
    expect(started.batch.status).toBe("extracting");
    const readClaim = (await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!;
    expect(readClaim.step.step).toBe("read_document");
    // Run that step through the service of a second instance, then let its lease run out mid-save by claiming the save.
    const exec = service(pool(), read) as unknown as { executeJobStep(c: unknown): Promise<Parameters<PostgresRepository["completeStep"]>[2]> };
    const completion = await exec.executeJobStep(readClaim);
    expect(await repo.completeStep(readClaim.step.id, readClaim.claimId, completion, clock)).toBe(true);
    const saveClaim = (await repo.claimStep({ batchId: batch.id }, randomUUID(), clock, LEASE))!; // claimed, then the server dies
    expect(saveClaim.step.step).toBe("save_reading");
    clock = new Date(clock.getTime() + LEASE + 1000);
    expect(await svcInternals.runner.recover({ batchId: batch.id })).toBe(1);
    const view = await first.view(batch.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store"]);
    expect(reads).toBe(1);
    const [job] = await first.jobs(batch.id);
    expect(job).toMatchObject({ status: "needs_review", steps: [{ step: "read_document", attempt: 1 }, { step: "save_reading", attempt: 2, status: "succeeded" }] });
    const understood = await db.sql`select count(*)::int as n from audit_events where batch_id = ${batch.id}::uuid and action = 'document_understood'`;
    expect(understood[0].n).toBe(1);
    expect(view.orders).toEqual([]); // nothing approved
  });
});
