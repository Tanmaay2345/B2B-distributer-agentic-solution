import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "../ports";
import { BatchService } from "../service";
import { RuleBasedInterpreter } from "../voice/offline";
import { AgentService } from "./orchestrator";

/**
 * D-143 (Phase 2): the conversational agent drives the backend orchestration only through it. With document jobs on,
 * a reading the agent starts is a durable job (the agent keeps its id and never reads the document itself); a reading
 * that outlasts the request is FOLLOWED — not "interrupted" — and the next status check advances it; the backend's own
 * progress events come with the task; a retailer that looks like one on record is asked about with the backend's own
 * question and the answer is validated by the backend. Offline: fake readers, synthetic names.
 */
const ASK = "Process today's distributor slips and prepare draft orders for each retailer.";
const A = { userId: "anita", orgId: "org-a" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0, n]);
const f = (v: string) => ({ status: "present" as const, value: v, raw: v });
const none = { status: "missing" as const, value: null, raw: null };
const slip = (retailer: string, product = "Maggi", qty = "4"): ExtractionOutput => ({ is_sales_document: true, retailer_groups: [{ retailer_name: f(retailer), delivery_date_or_instructions: none, rows: [{ product_name: f(product), quantity: f(qty), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] });

let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "agent-jobs-"));
  clock = new Date("2026-11-14T05:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** The answer of each document by its last byte; `slow` documents take 130 s and then time out (fake clock). */
function setup(answers: Record<number, ExtractionOutput>, opts: { slow?: number[]; scope?: string } = {}) {
  const calls = { primary: 0, fallback: 0 };
  const answerOf = (bytes: Uint8Array) => answers[bytes[bytes.length - 1]];
  const primary: Extractor = {
    provider: "gemini",
    model: "g",
    demo: false,
    extract: async ({ bytes }) => {
      calls.primary++;
      if (opts.slow?.includes(bytes[bytes.length - 1])) {
        clock = new Date(clock.getTime() + 130_000);
        throw new ExtractionError("Gemini did not answer in time", "provider_timeout");
      }
      return structuredClone(answerOf(bytes));
    },
  };
  const fallbackDocumentReader = { ...readerFromExtractor({ provider: "google-cloud-vision", model: "v", demo: false, extract: async ({ bytes }) => (calls.fallback++, structuredClone(answerOf(bytes))) }), kind: "ocr" as const };
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const now = () => clock;
  const make = (scope?: string) => {
    const batches = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: primary, fallbackDocumentReader, now, sleep: async () => {}, documentJobs: true, jobScope: scope });
    return { batches, agent: new AgentService({ batches, repo, interpreter: new RuleBasedInterpreter(), now, background: false }) };
  };
  const { batches, agent } = make(opts.scope);
  /** One scheduler tick, exactly as POST /api/internal/jobs/tick runs it: the job steps due, then following agent tasks. */
  const tick = async (on = { batches, agent }) => {
    await on.batches.dispatchJobs("scheduler");
    return on.agent.advanceFollowing({ until: Number.MAX_SAFE_INTEGER });
  };
  return { agent, batches, make, tick, a: agent.forActor(A), docs: batches.forActor(A), calls };
}

async function startAndConfirm(a: ReturnType<AgentService["forActor"]>) {
  const planned = await a.start({ text: ASK });
  expect(planned.state).toBe("awaiting_plan_confirmation");
  return a.confirmPlan(planned.id, { revision: planned.revision, allowPaidExtraction: true });
}

describe("the agent reads through the job system (D-143)", () => {
  it("each reading is a document job; the task keeps the job id; nothing is read twice; the task moves on", async () => {
    const { a, docs, calls } = setup({ 1: slip("Raju General Store"), 2: slip("Patel Kirana", "Salt", "2") });
    await docs.upload({ bytes: PNG(1), originalName: "one.png" });
    await docs.upload({ bytes: PNG(2), originalName: "two.png" });
    const t = await startAndConfirm(a);
    expect(t.state).toBe("awaiting_approval");
    expect(t.following ?? null).toBeNull();
    expect(calls).toEqual({ primary: 2, fallback: 0 });
    for (const d of t.documents) {
      const jobs = await docs.jobs(d.batchId);
      expect(jobs).toHaveLength(1);
      expect(d.jobId).toBe(jobs[0].id);
      expect(jobs[0].status).toBe("needs_review");
    }
    // Approval is still the person's: nothing was approved and no draft order exists.
    expect(t.documents.every((d) => d.status === "ready" && d.orderIds.length === 0)).toBe(true);
    // Production voice test 2026-11-15: readings done within seconds stay in the view while recent, so the voice can
    // still say what was found (each listener says an event once).
    const view = await a.get(t.id);
    expect(view.progress?.map((p) => p.name).sort()).toEqual(["one.png", "two.png"]);
    for (const p of view.progress ?? []) expect(p.events.map((e) => e.kind)).toEqual(expect.arrayContaining(["document_read", "saved"]));
    expect(view.progress?.flatMap((p) => p.events).find((e) => e.kind === "document_read" && e.found?.retailers.includes("Raju General Store"))).toBeTruthy();
  });

  it("a reading that outlasts the request is followed, not interrupted; the backend's progress comes with it; the scheduler finishes it", async () => {
    const { a, docs, calls, tick } = setup({ 3: slip("Raju General Store") }, { slow: [3] });
    await docs.upload({ bytes: PNG(3), originalName: "slow.png" });
    const t = await startAndConfirm(a);
    // Gemini used the request's budget (130 s > 125 s): the fallback is due, the request stopped claiming.
    expect(t.state).toBe("executing");
    expect(t.following).toMatchObject({ until: null });
    expect(t.interrupted).toBe(false);
    expect(t.label).toBe("Reading documents — following their processing");
    const seen = await a.get(t.id);
    const events = seen.progress![0].events.map((e) => e.kind);
    expect(events).toEqual(expect.arrayContaining(["received", "reading_started", "fallback_started"])); // stages that happened
    expect(events).not.toContain("saved"); // and not one that has not
    expect(seen.progress![0].jobId).toBe(t.documents[0].jobId);
    expect(calls).toEqual({ primary: 1, fallback: 0 });
    // The scheduler's tick: its dispatch runs the due fallback step; then the task takes in what finished.
    expect(await tick()).toBe(1);
    const after = await a.get(t.id);
    expect(after.state).toBe("awaiting_approval");
    expect(after.following ?? null).toBeNull();
    expect(calls).toEqual({ primary: 1, fallback: 1 }); // Gemini not asked again; the fallback read once
    // A second tick has nothing to do.
    expect(await tick()).toBe(0);
    expect((await a.get(t.id)).revision).toBe(after.revision);
  });

  it("cancelling while following closes the task at once; the document's job is left to the backend", async () => {
    const { a, docs, tick } = setup({ 4: slip("Raju General Store") }, { slow: [4] });
    await docs.upload({ bytes: PNG(4), originalName: "slow.png" });
    const t = await startAndConfirm(a);
    expect(t.following).toBeTruthy();
    const cancelled = await a.cancel(t.id);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.following ?? null).toBeNull();
    expect(await tick()).toBe(0); // nothing follows any more
    expect((await a.get(t.id)).state).toBe("cancelled");
  });
});

describe("the backend works without any browser; the frontend only observes (D-144)", () => {
  it("looking at the task changes nothing: no job step runs, the task does not move, however often it is read", async () => {
    const { a, docs, calls } = setup({ 7: slip("Raju General Store") }, { slow: [7] });
    await docs.upload({ bytes: PNG(7), originalName: "slow.png" });
    const t = await startAndConfirm(a);
    for (let i = 0; i < 5; i++) await a.get(t.id);
    const seen = await a.get(t.id);
    expect(seen.revision).toBe(t.revision);
    expect(seen.state).toBe("executing");
    expect(calls).toEqual({ primary: 1, fallback: 0 }); // the due fallback was NOT run by reading the task
    const [job] = await docs.jobs(t.documents[0].batchId);
    expect(job.steps.map((x) => `${x.step}=${x.status}`)).toEqual(["read_document=succeeded", "fallback_read=pending"]);
  });

  it("the person closes everything: scheduler ticks alone run the jobs and move the task to approval; on return it is there", async () => {
    const { agent, docs, calls, tick } = setup({ 8: slip("Raju General Store"), 9: slip("Patel Kirana", "Salt", "2") }, { slow: [8, 9] });
    await docs.upload({ bytes: PNG(8), originalName: "one.png" });
    await docs.upload({ bytes: PNG(9), originalName: "two.png" });
    const t = await startAndConfirm(agent.forActor(A));
    expect(t.following).toBeTruthy();
    // No GET, no panel, no voice session from here on.
    for (let i = 0; i < 5; i++) await tick();
    // The person (or a new voice session) comes back and reads the task: the same task, the same job ids.
    const back = await agent.forActor(A).get(t.id);
    expect(back.state).toBe("awaiting_approval");
    expect(back.documents.map((d) => d.jobId)).toEqual(t.documents.map((d) => d.jobId));
    expect(calls).toEqual({ primary: 2, fallback: 2 });
    expect(back.documents.every((d) => d.orderIds.length === 0)).toBe(true); // approval is still theirs
  });

  it("two ticks at the same moment advance a task once; nothing is read or saved twice", async () => {
    const { a, docs, calls, batches, agent } = setup({ 10: slip("Raju General Store") }, { slow: [10] });
    await docs.upload({ bytes: PNG(10), originalName: "slow.png" });
    const t = await startAndConfirm(a);
    await batches.dispatchJobs("scheduler"); // the fallback step ran; the task has not moved yet
    await Promise.all([agent.advanceFollowing({ until: Number.MAX_SAFE_INTEGER }), agent.advanceFollowing({ until: Number.MAX_SAFE_INTEGER })]);
    const after = await a.get(t.id);
    expect(after.state).toBe("awaiting_approval");
    expect(calls).toEqual({ primary: 1, fallback: 1 });
    const audit = (await docs.audit(t.documents[0].batchId)) as { action: string }[];
    expect(audit.filter((e) => e.action === "document_understood")).toHaveLength(1);
  });

  it("another environment's scheduler never advances this environment's task (scope, D-118)", async () => {
    const { a, docs, make, tick } = setup({ 11: slip("Raju General Store") }, { slow: [11], scope: "production" });
    await docs.upload({ bytes: PNG(11), originalName: "slow.png" });
    const t = await startAndConfirm(a);
    expect(t.following).toMatchObject({ scope: "production" });
    const preview = make("preview");
    expect(await tick(preview)).toBe(0);
    expect((await a.get(t.id)).state).toBe("executing");
    expect(await tick()).toBe(1);
    expect((await a.get(t.id)).state).toBe("awaiting_approval");
  });

  it("the scheduler advances each organisation's task as its own owner; neither sees the other's documents", async () => {
    const { agent, batches, calls, tick } = setup({ 12: slip("Raju General Store"), 13: slip("Sharma Traders", "Atta", "5") }, { slow: [12, 13] });
    const B = { userId: "bharat", orgId: "org-b" };
    await batches.forActor(A).upload({ bytes: PNG(12), originalName: "a.png" });
    await batches.forActor(B).upload({ bytes: PNG(13), originalName: "b.png" });
    const ta = await startAndConfirm(agent.forActor(A));
    const tb = await startAndConfirm(agent.forActor(B));
    for (let i = 0; i < 3; i++) await tick();
    const [va, vb] = [await agent.forActor(A).get(ta.id), await agent.forActor(B).get(tb.id)];
    expect([va.state, vb.state]).toEqual(["awaiting_approval", "awaiting_approval"]);
    expect(va.documents.map((d) => d.name)).toEqual(["a.png"]);
    expect(vb.documents.map((d) => d.name)).toEqual(["b.png"]);
    expect(va.documents[0].retailers.map((r) => r.name)).toEqual(["Raju General Store"]);
    expect(vb.documents[0].retailers.map((r) => r.name)).toEqual(["Sharma Traders"]);
    await expect(agent.forActor(B).get(ta.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(calls.fallback).toBe(2);
  });
});

describe("a retailer that looks like one on record is asked about, and the backend decides (D-143)", () => {
  async function lookAlike() {
    const s = setup({ 5: slip("Raju General Store"), 6: slip("Raju Store", "Parle-G", "6") });
    // A document already read with "Raju General Store" (the organisation's record), then one with "Raju Store".
    const first = await s.docs.upload({ bytes: PNG(5), originalName: "earlier.png" });
    await (await s.docs.startReading(first.id, { allowPaid: true })).finish();
    await s.docs.upload({ bytes: PNG(6), originalName: "today.png" });
    const t = await startAndConfirm(s.a);
    return { ...s, t };
  }

  it("the backend's own placement question, with its options; an answer that is none of them is asked again", async () => {
    const { a, t } = await lookAlike();
    expect(t.state).toBe("awaiting_clarification");
    const q = t.pending!.kind === "question" ? t.pending!.question : null;
    expect(q).toMatchObject({ kind: "placement", expects: "choice" });
    expect(q!.text).toMatch(/Raju Store/);
    expect(q!.choices).toEqual(["Yes, Raju General Store", "No, it's a different store"]); // the backend's own options
    const again = await a.answer(t.id, { revision: t.revision, questionId: q!.id, answer: "Sharma Traders" });
    expect(again.state).toBe("awaiting_clarification");
    expect(again.pending!.kind === "question" && again.pending!.question.error).toMatch(/Please say one of/);
  });

  it("'same as the one on record': recorded by the backend; the section is placed, not merged into another document", async () => {
    const { a, t, docs } = await lookAlike();
    const q = t.pending!.kind === "question" ? t.pending!.question : null;
    const done = await a.answer(t.id, { revision: t.revision, questionId: q!.id, answer: "Raju General Store" });
    expect(done.state).toBe("awaiting_approval");
    const today = done.documents.find((d) => d.name === "today.png")!;
    const view = await docs.view(today.batchId);
    expect(view.batch.review!.understanding!.placements[0]).toMatchObject({ answered: true });
    expect(view.issues.filter((i) => i.severity === "blocking")).toEqual([]);
    // Its line stays on its own document and its own retailer section.
    expect(view.batch.review!.rows.map((r) => r.productName.value)).toEqual(["Parle-G"]);
    expect(done.documents.every((d) => d.orderIds.length === 0)).toBe(true); // nothing approved
  });

  it("'yes' means the one store on record; 'no' / 'naya' means a new store — each recorded by the backend", async () => {
    for (const [answer, choice] of [["yes", "known"], ["haan", "known"], ["no", "new"], ["naya store", "new"]] as const) {
      await rm(dir, { recursive: true, force: true });
      dir = await mkdtemp(path.join(tmpdir(), "agent-jobs-"));
      const { a, t, docs } = await lookAlike();
      const q = t.pending!.kind === "question" ? t.pending!.question : null;
      const done = await a.answer(t.id, { revision: t.revision, questionId: q!.id, answer });
      const today = done.documents.find((d) => d.name === "today.png")!;
      const review = (await docs.view(today.batchId)).batch.review!;
      expect(review.understanding!.placements[0].answered, answer).toBe(true);
      // The backend's own outcome: "same store" takes the name on record; "new store" keeps the name as read.
      expect(review.groups[0].retailerName.value, answer).toBe(choice === "known" ? "Raju General Store" : "Raju Store");
    }
  });

  it("'skip' leaves it for the person on the review page: not guessed, still blocking", async () => {
    const { a, t, docs } = await lookAlike();
    const q = t.pending!.kind === "question" ? t.pending!.question : null;
    const done = await a.answer(t.id, { revision: t.revision, questionId: q!.id, answer: "skip" });
    const today = done.documents.find((d) => d.name === "today.png")!;
    expect((await docs.view(today.batchId)).issues.map((i) => i.code)).toContain("RETAILER_NOT_CONFIRMED");
  });
});
