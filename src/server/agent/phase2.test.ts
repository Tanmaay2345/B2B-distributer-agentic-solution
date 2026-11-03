import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { SyntheticExtractor } from "../extractors/synthetic";
import type { Extractor } from "../ports";
import { BatchService, ServiceError } from "../service";
import { RuleBasedInterpreter } from "../voice/offline";
import { isActiveTask } from "@/domain/agent";
import { AgentService, type AgentTaskView, type AgentTimings } from "./orchestrator";

/**
 * Phase 2 — document-processing workflow (DESIGN.md §E.16). Synthetic slips and controlled
 * mock extractors only; real services and JSON storage; no network.
 */

export const ASK = "Process today's distributor slips and prepare draft orders for each retailer.";
export const SLIP = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), "eval/synthetic/images", name)));
export const A = { userId: "anita", orgId: "org-a" };
export const B = { userId: "bharat", orgId: "org-b" };
export const clock = new Date("2026-10-22T05:00:00Z");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-p2-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Counts reads and can hold the n-th read at a gate. */
export function countingExtractor(inner: Extractor = new SyntheticExtractor()) {
  const reads: number[] = [];
  let n = 0;
  const holds = new Map<number, { open: () => void; opened: Promise<void>; reached: Promise<void>; entered: () => void }>();
  const hold = (k: number) => {
    let open!: () => void;
    let entered!: () => void;
    const g = { opened: new Promise<void>((r) => (open = r)), reached: new Promise<void>((r) => (entered = r)), open: () => open(), entered: () => entered() };
    holds.set(k, g);
    return g;
  };
  const extractor: Extractor = {
    provider: inner.provider,
    model: inner.model,
    demo: inner.demo,
    extract: async (input) => {
      const k = ++n;
      reads.push(k);
      const g = holds.get(k);
      if (g) {
        g.entered();
        await g.opened;
      }
      return inner.extract(input);
    },
  };
  return { extractor, reads, hold };
}

export function setup(dirPath: string, extractor: Extractor = new SyntheticExtractor(), opts: { background?: boolean; timings?: Partial<AgentTimings>; realClock?: boolean; batches?: typeof BatchService } = {}) {
  const repo = new JsonFileRepository(path.join(dirPath, "db.json"));
  const now = opts.realClock ? () => new Date() : () => clock;
  const Service = opts.batches ?? BatchService;
  const batches = new Service({ storage: new LocalDocumentStorage(path.join(dirPath, "docs")), repo, extractor, interpreter: new RuleBasedInterpreter(), now });
  const agent = new AgentService({ batches, repo, interpreter: new RuleBasedInterpreter(), now, background: opts.background ?? false, timings: opts.timings });
  return { repo, batches, agent, a: agent.forActor(A), b: agent.forActor(B), docs: batches.forActor(A), docsB: batches.forActor(B) };
}

export async function code(p: Promise<unknown>) {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
}

export const planDocs = (t: AgentTaskView) => {
  if (t.pending?.kind !== "plan") throw new Error(`expected a plan, got ${t.state}`);
  return t.pending.documents;
};

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
export const row = (name: string, qty: string | null, unit: string | null = "pcs") => ({ product_name: f(name), quantity: f(qty), unit: f(unit), selling_rate: f(null), discount_or_scheme: f(null) });
export const fixture = (groups: { name: string | null; rows: ReturnType<typeof row>[] }[], unassigned: ReturnType<typeof row>[] = []): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: groups.map((g) => ({ retailer_name: f(g.name), delivery_date_or_instructions: f(null), rows: g.rows })),
  unassigned_rows: unassigned,
  document_notes: [],
});
export const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

describe("Step 1 — select documents", () => {
  it("the plan lists every document with what would happen to it", async () => {
    const { a, docs } = setup(dir);
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const read = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    await docs.runExtraction(read.id); // already read
    const t = await a.start({ text: ASK });
    expect(planDocs(t).map((d) => [d.name, d.action])).toEqual([
      ["s01.png", "read"],
      ["s02.png", "check"],
    ]);
  });

  it("processes only the selected subset; unselected documents are untouched and reported as not selected", async () => {
    const { extractor, reads } = countingExtractor();
    const { a, docs } = setup(dir, extractor);
    const d1 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const d2 = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision, batchIds: [d2.id] });
    expect(reads).toHaveLength(1);
    expect((await docs.view(d1.id)).batch.status).toBe("uploaded"); // not read
    expect(t.documents.find((d) => d.batchId === d1.id)).toMatchObject({ status: "skipped", message: "Not selected for this task." });
    if (t.pending?.kind !== "approval") throw new Error(t.state);
    expect(t.pending.documents.map((d) => d.batchId)).toEqual([d2.id]); // only the selected one is offered
  });

  it.each([
    ["an unknown id", () => ["not-a-real-document"]],
    ["the same document twice", (ids: string[]) => [ids[0], ids[0]]],
    ["nothing", () => []],
  ])("refuses selecting %s and leaves the task unchanged", async (_, pick) => {
    const { a, docs } = setup(dir);
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    expect(await code(a.confirmPlan(t.id, { revision: t.revision, batchIds: pick([d.id]) }))).toBe("VALIDATION_FAILED");
    const after = await a.get(t.id);
    expect(after.revision).toBe(t.revision);
    expect(after.state).toBe("awaiting_plan_confirmation");
    expect((await docs.view(d.id)).batch.status).toBe("uploaded");
  });

  it("refuses another organisation's document and an already approved document", async () => {
    const { a, docs, docsB } = setup(dir);
    const theirs = await docsB.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "theirs.png" });
    const done = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "done.png" });
    await docs.runExtraction(done.id);
    await docs.confirm(done.id, (await docs.view(done.id)).batch.revision);
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "mine.png" });
    const t = await a.start({ text: ASK });
    expect(planDocs(t).find((d) => d.batchId === done.id)).toMatchObject({ action: "skip" });
    expect(await code(a.confirmPlan(t.id, { revision: t.revision, batchIds: [theirs.id] }))).toBe("VALIDATION_FAILED");
    expect(await code(a.confirmPlan(t.id, { revision: t.revision, batchIds: [done.id] }))).toBe("VALIDATION_FAILED");
    expect((await docsB.view(theirs.id)).batch.status).toBe("uploaded");
  });
});

describe("Steps 2–3 — which documents need reading; background reading with per-document status", () => {
  it("in background mode the request returns at once; documents show their own status; the work finishes in the background", async () => {
    const { extractor, reads, hold } = countingExtractor();
    const { a, agent, docs } = setup(dir, extractor, { background: true });
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    const g = hold(1);
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.state).toBe("executing"); // returned before reading finished
    await g.reached;
    const mid = await a.get(t.id);
    expect(mid.documents.map((d) => d.status)).toEqual(["reading", "pending"]);
    expect(mid.interrupted).toBe(false);
    g.open();
    await agent.idle();
    const done = await a.get(t.id);
    expect(done.state).toBe("awaiting_approval");
    expect(done.documents.map((d) => d.status)).toEqual(["ready", "ready"]);
    expect(reads).toHaveLength(2);
  });

  it("does not re-read a document that is already read; checks it only", async () => {
    const { extractor, reads } = countingExtractor();
    const { a, docs } = setup(dir, extractor);
    const d = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    await docs.runExtraction(d.id);
    expect(reads).toHaveLength(1);
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(reads).toHaveLength(1); // no second read
    expect(t.documents[0]).toMatchObject({ status: "ready", done: [] }); // this task did not read it
  });

  it("waits for a reading already in progress instead of starting a second one", async () => {
    const { extractor, reads, hold } = countingExtractor();
    const { a, agent, docs } = setup(dir, extractor, { background: true, timings: { pollMs: 10 } });
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const g = hold(1);
    const other = docs.runExtraction(d.id); // e.g. started by the upload screen
    await g.reached;
    let t = await a.start({ text: ASK });
    expect(planDocs(t)[0]).toMatchObject({ action: "wait" });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await new Promise((r) => setTimeout(r, 40));
    expect((await a.get(t.id)).documents[0]).toMatchObject({ status: "reading", message: expect.stringMatching(/another operation; waiting/) });
    g.open();
    await other;
    await agent.idle();
    expect(reads).toHaveLength(1); // still only the original read
    expect((await a.get(t.id)).documents[0].status).toBe("ready");
  });

  it("stops waiting after the limit and says the document is still being read", async () => {
    const { extractor, hold } = countingExtractor();
    const { a, agent, docs } = setup(dir, extractor, { background: true, timings: { pollMs: 10, waitForReadingMs: 60 } });
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const g = hold(1);
    const other = docs.runExtraction(d.id);
    await g.reached;
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await agent.idle();
    const after = await a.get(t.id);
    expect(after.state).toBe("partially_completed");
    expect(after.documents[0]).toMatchObject({ status: "needs_review", message: expect.stringMatching(/Still being read by another operation/) });
    g.open();
    await other;
  });

  it("tracks documents independently: one fails to read, the other is ready", async () => {
    const syn = new SyntheticExtractor();
    let n = 0;
    const flaky: Extractor = { provider: "synthetic", model: null, demo: true, extract: async (i) => (++n === 1 ? Promise.reject(new Error("blurred photo")) : syn.extract(i)) };
    const { a, docs } = setup(dir, flaky);
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.documents.map((d) => [d.name, d.status])).toEqual([
      ["s01.png", "extraction_failed"],
      ["s02.png", "ready"],
    ]);
    expect(t.documents[0].message).toMatch(/Extraction failed unexpectedly/);
    expect(t.state).toBe("awaiting_approval"); // the failure does not block the other document
  });

  it("a slow read keeps the task alive (heartbeat), so it is never shown as interrupted", async () => {
    const { extractor, hold } = countingExtractor();
    const { a, agent, repo, docs } = setup(dir, extractor, { background: true, realClock: true, timings: { leaseMs: 300, heartbeatMs: 40 } });
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const g = hold(1);
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await g.reached;
    await new Promise((r) => setTimeout(r, 800)); // well past the 300 ms lease
    const mid = (await repo.getAgentTask(t.id))!;
    expect(isActiveTask(mid, new Date())).toBe(true);
    expect((await a.get(t.id)).interrupted).toBe(false);
    expect(await code(a.retry(t.id, {}))).toBe("INVALID_TRANSITION"); // cannot be taken over
    g.open();
    await agent.idle();
    expect((await a.get(t.id)).state).toBe("awaiting_approval");
  });

  it("a read that exceeds the timeout is reported, not left hanging", async () => {
    const { extractor, hold } = countingExtractor();
    const { a, agent, docs } = setup(dir, extractor, { background: true, timings: { readTimeoutMs: 50 } });
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const g = hold(1);
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await agent.idle();
    const after = await a.get(t.id);
    expect(after.documents[0]).toMatchObject({ status: "extraction_failed", message: expect.stringMatching(/did not finish within 0 s|did not finish within/) });
    g.open(); // the extraction itself finishes later
    await new Promise((r) => setTimeout(r, 30));
    expect((await docs.view(d.id)).batch.status).toBe("in_review");
  });

  it("an unexpected error in background work is recorded on the task, never lost", async () => {
    class Broken extends BatchService {
      async view(): Promise<never> {
        throw new Error("storage unavailable");
      }
    }
    const { a, agent, docs } = setup(dir, new SyntheticExtractor(), { background: true, batches: Broken });
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await agent.idle();
    const after = await a.get(t.id);
    expect(after.state).toBe("failed");
    expect(after.outcome?.summary).toMatch(/^Failed: storage unavailable/);
  });

  it("cancelling during background reading keeps the completed read and reports it", async () => {
    const { extractor, hold } = countingExtractor();
    const { a, agent, docs } = setup(dir, extractor, { background: true });
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    const g = hold(1);
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await g.reached;
    expect((await a.cancel(t.id)).cancelRequested).toBeTruthy();
    g.open();
    await agent.idle();
    const after = await a.get(t.id);
    expect(after.state).toBe("cancelled");
    expect(after.outcome?.summary).toBe("Cancelled. Completed before stopping: s01.png: read (now in review). Not done: s01.png: not checked; s02.png: not read.");
  });
});

describe("Step 4 — recover one failed or unreadable document without restarting the task", () => {
  function flakyOnce() {
    const syn = new SyntheticExtractor();
    let n = 0;
    const extractor: Extractor = { provider: "synthetic", model: null, demo: true, extract: async (i) => (++n === 1 ? Promise.reject(new Error("blurred photo")) : syn.extract(i)) };
    return { extractor, calls: () => n };
  }

  it("retry reading recovers the failed document only; the other document is not read again", async () => {
    const { extractor, calls } = flakyOnce();
    const { a, docs } = setup(dir, extractor);
    const bad = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.state).toBe("awaiting_approval");
    expect(calls()).toBe(2);
    t = await a.recoverDocument(t.id, { revision: t.revision, batchId: bad.id, action: "read" });
    expect(calls()).toBe(3); // only the failed document was read again
    expect(t.documents.map((d) => [d.name, d.status])).toEqual([
      ["s01.png", "ready"],
      ["s02.png", "ready"],
    ]);
    expect(t.documents[0].done).toEqual(["reading attempted, failed: Extraction failed unexpectedly. Please retry or enter the order manually.", "read (now in review)"]);
    if (t.pending?.kind !== "approval") throw new Error(t.state);
    expect(t.pending.documents).toHaveLength(2);
  });

  it("after a timed-out read, retry picks up the finished result instead of reading again", async () => {
    const { extractor, reads, hold } = countingExtractor();
    const { a, agent, docs } = setup(dir, extractor, { background: true, timings: { readTimeoutMs: 40 } });
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const g = hold(1);
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    await agent.idle();
    t = await a.get(t.id);
    expect(t.documents[0].status).toBe("extraction_failed");
    g.open();
    await new Promise((r) => setTimeout(r, 30));
    expect((await docs.view(d.id)).batch.status).toBe("in_review");
    t = await a.recoverDocument(t.id, { revision: t.revision, batchId: d.id, action: "read" });
    await agent.idle();
    t = await a.get(t.id);
    expect(reads).toHaveLength(1); // never read twice
    expect(t.documents[0].status).toBe("ready");
    expect(t.log.some((l) => /already read meanwhile; the result is used/.test(l.label))).toBe(true);
  });

  it("manual entry keeps the source document and leaves the document for entry on its page", async () => {
    const failing: Extractor = { provider: "synthetic", model: null, demo: true, extract: async () => Promise.reject(new Error("unreadable")) };
    const { a, docs } = setup(dir, failing);
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.state).toBe("failed");
    expect(t.outcome?.failed[0]).toMatch(/^s01\.png: Extraction failed unexpectedly/);
    t = await a.recoverDocument(t.id, { revision: t.revision, batchId: d.id, action: "manual" });
    expect((await docs.view(d.id)).batch.status).toBe("in_review");
    expect((await docs.document(d.id)).bytes.length).toBeGreaterThan(1000); // source preserved
    expect(t.documents[0]).toMatchObject({ status: "needs_review", done: expect.arrayContaining(["manual entry started"]) });
    expect(t.state).toBe("partially_completed");
    expect(t.outcome?.manualReview[0]).toMatch(/^s01\.png: /);
  });

  it.each([
    ["a document not in the task", "not-in-task", "read"],
    ["manual entry for a document that was read", "ready", "manual"],
    ["reading again a document that is ready", "ready", "read"],
  ] as const)("refuses %s and leaves the task unchanged", async (_, which, action) => {
    const { a, docs } = setup(dir);
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    const batchId = which === "not-in-task" ? "someone-elses-document" : d.id;
    expect(await code(a.recoverDocument(t.id, { revision: t.revision, batchId, action }))).toBe("VALIDATION_FAILED");
    expect((await a.get(t.id)).revision).toBe(t.revision);
  });

  it("recovering a document of a finished task re-opens it only if no other task is active", async () => {
    const { extractor } = flakyOnce();
    const { a, docs } = setup(dir, extractor);
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.state).toBe("failed");
    const other = await a.start({ text: ASK });
    expect(await code(a.recoverDocument(t.id, { revision: t.revision, batchId: d.id, action: "read" }))).toBe("TASK_ACTIVE");
    await a.cancel(other.id);
    t = await a.recoverDocument(t.id, { revision: t.revision, batchId: d.id, action: "read" });
    expect(t.state).toBe("awaiting_approval");
  });
});

describe("Step 5 — review questions from the slip's own data (nothing invented)", () => {
  async function toFirstQuestion(out: ExtractionOutput, dirPath = dir) {
    const env = setup(dirPath, new FixtureExtractor(out));
    const doc = await env.docs.upload({ bytes: PNG(7), originalName: "slip.png" });
    let t = await env.a.start({ text: ASK });
    t = await env.a.confirmPlan(t.id, { revision: t.revision });
    return { ...env, doc, t };
  }
  const q = (t: AgentTaskView) => {
    if (t.pending?.kind !== "question") throw new Error(`expected a question, got ${t.state}`);
    return t.pending.question;
  };
  const change = (t: AgentTaskView) => {
    if (t.pending?.kind !== "change") throw new Error(`expected a change, got ${t.state}`);
    return t.pending;
  };

  it("review data carries every field the slip has, with line ids and the source document", async () => {
    const out = fixture([{ name: "Gupta Kirana", rows: [{ ...row("Parle-G 70g", "2", "case"), selling_rate: { status: "present" as const, value: "48", raw: "48" }, discount_or_scheme: { status: "present" as const, value: "1+1 free", raw: "1+1 free" } }] }]);
    const { t, doc } = await toFirstQuestion(out);
    const d = t.documents[0];
    expect(d.batchId).toBe(doc.id);
    expect(d.retailers[0]).toMatchObject({ name: "Gupta Kirana", groupId: expect.any(String), lines: [{ product: "Parle-G 70g", quantity: "2", unit: "case", rate: "48", scheme: "1+1 free", rowId: expect.any(String) }] });
  });

  it("a line with no retailer: asks which retailer on THIS slip, refuses names that are not on it, then moves it after confirmation", async () => {
    const out = fixture([{ name: "Gupta Kirana", rows: [row("Tata Salt 1kg", "20")] }, { name: "Raju General Store", rows: [row("Colgate 100g", "24")] }], [row("Lux Soap 100g", "4", "box")]);
    const { a, docs, doc, t: t0 } = await toFirstQuestion(out);
    expect(q(t0)).toMatchObject({ kind: "assign", choices: ["Gupta Kirana", "Raju General Store"] });
    expect(q(t0).text).toMatch(/"Lux Soap 100g" \(4 box\) is not linked to a retailer/);
    let t = await a.answer(t0.id, { revision: t0.revision, questionId: q(t0).id, answer: "Sharma Traders" });
    expect(q(t).error).toMatch(/is not a retailer on this document/);
    expect((await docs.view(doc.id)).batch.review!.groups).toHaveLength(2); // no retailer invented
    t = await a.answer(t.id, { revision: t.revision, questionId: q(t).id, answer: "raju" });
    expect(change(t).question).toBe('Move the line "Lux Soap 100g" from Unassigned to Raju General Store?');
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm" });
    const v = await docs.view(doc.id);
    expect(v.batch.review!.rows.find((r) => r.productName.value === "Lux Soap 100g")!.groupId).toBe(v.batch.review!.groups[1].id);
    expect(t.state).toBe("awaiting_approval");
    expect(t.documents[0].done).toContain('changed: Moved "Lux Soap 100g" to "Raju General Store"');
  });

  it("a missing retailer name is asked for and set only after confirmation", async () => {
    const out = fixture([{ name: null, rows: [row("Tata Salt 1kg", "20")] }]);
    const { a, docs, doc, t: t0 } = await toFirstQuestion(out);
    expect(q(t0)).toMatchObject({ kind: "field", target: { kind: "group", field: "retailerName" } });
    let t = await a.answer(t0.id, { revision: t0.revision, questionId: q(t0).id, answer: "Gupta Kirana" });
    expect((await docs.view(doc.id)).batch.review!.groups[0].retailerName.value).toBeNull(); // not yet
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm" });
    expect((await docs.view(doc.id)).batch.review!.groups[0].retailerName.value).toBe("Gupta Kirana");
    expect(t.state).toBe("awaiting_approval");
  });

  it("an unrecognised unit is asked about; 'keep' leaves it as written and does not block approval", async () => {
    const out = fixture([{ name: "Gupta Kirana", rows: [row("Parle-G 70g", "2", "dabba")] }]);
    const { a, docs, doc, t: t0 } = await toFirstQuestion(out);
    expect(q(t0)).toMatchObject({ kind: "unit", expects: "unit_or_keep" });
    expect(q(t0).text).toMatch(/Unit "dabba" .* is not in the known unit list/);
    const t = await a.answer(t0.id, { revision: t0.revision, questionId: q(t0).id, answer: "keep" });
    expect(t.state).toBe("awaiting_approval");
    expect((await docs.view(doc.id)).batch.review!.rows[0].unit.value).toBe("dabba");
  });

  it("an unrecognised unit can be corrected to a known unit; an unknown replacement is refused by the existing rules", async () => {
    const out = fixture([{ name: "Gupta Kirana", rows: [row("Parle-G 70g", "2", "dabba")] }]);
    const { a, docs, doc, t: t0 } = await toFirstQuestion(out);
    let t = await a.answer(t0.id, { revision: t0.revision, questionId: q(t0).id, answer: "tinbox" });
    expect(q(t).error).toMatch(/Unit "tinbox" is not recognised/);
    t = await a.answer(t.id, { revision: t.revision, questionId: q(t).id, answer: "box" });
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm" });
    expect((await docs.view(doc.id)).batch.review!.rows[0].unit.value).toBe("box");
    expect(t.state).toBe("awaiting_approval");
  });

  it("a duplicate line: 'remove' deletes the second line after confirmation; 'keep' keeps both", async () => {
    const out = fixture([{ name: "Gupta Kirana", rows: [row("Parle-G 70g", "2", "case"), row("Parle-G 70g", "2", "case")] }]);
    const { a, docs, doc, t: t0 } = await toFirstQuestion(out);
    expect(q(t0)).toMatchObject({ kind: "duplicate", expects: "remove_or_keep" });
    let t = await a.answer(t0.id, { revision: t0.revision, questionId: q(t0).id, answer: "maybe" });
    expect(q(t).error).toBe('Please say "remove" or "keep".');
    t = await a.answer(t.id, { revision: t.revision, questionId: q(t).id, answer: "remove" });
    expect(change(t).question).toMatch(/^Delete the line "Parle-G 70g" for Gupta Kirana\?/);
    expect((await docs.view(doc.id)).batch.review!.rows).toHaveLength(2); // nothing removed yet
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm" });
    expect((await docs.view(doc.id)).batch.review!.rows).toHaveLength(1);
    expect(t.state).toBe("awaiting_approval");

    const dir2 = await mkdtemp(path.join(tmpdir(), "kirana-p2-dup-"));
    try {
      const env2 = await toFirstQuestion(out, dir2);
      const kept = await env2.a.answer(env2.t.id, { revision: env2.t.revision, questionId: q(env2.t).id, answer: "keep" });
      expect(kept.state).toBe("awaiting_approval");
      expect((await env2.docs.view(env2.doc.id)).batch.review!.rows).toHaveLength(2);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  });
});

describe("Step 6 — typed corrections are proposals, validated and confirmed through the existing rules", () => {
  async function atApproval(out?: ExtractionOutput) {
    const env = setup(dir, out ? new FixtureExtractor(out) : new SyntheticExtractor());
    const doc = out ? await env.docs.upload({ bytes: PNG(9), originalName: "slip.png" }) : await env.docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await env.a.start({ text: ASK });
    t = await env.a.confirmPlan(t.id, { revision: t.revision });
    if (t.state !== "awaiting_approval") throw new Error(t.state);
    return { ...env, doc, t };
  }
  const colgate = async (docs: ReturnType<typeof setup>["docs"], id: string) => (await docs.view(id)).batch.review!.rows.find((r) => r.productName.value === "Colgate 100g")!.quantity.value;

  it("a typed quantity change needs the exact number; afterwards approval is offered at the new revision", async () => {
    const { a, docs, doc, t: t0 } = await atApproval();
    const offered = t0.pending?.kind === "approval" ? t0.pending.documents[0].revision : -1;
    let t = await a.correct(t0.id, { revision: t0.revision, batchId: doc.id, text: "Change Colgate quantity to 30 for Raju General Store" });
    if (t.pending?.kind !== "change") throw new Error(t.state);
    expect(t.pending.question).toBe('Change the quantity of "Colgate 100g" for Raju General Store from "24" to "30"?');
    expect(t.pending.valueCheck).toMatchObject({ value: "30", before: "24", mustRetype: false });
    expect(await colgate(docs, doc.id)).toBe(24); // nothing applied yet
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm" });
    expect(t.state).toBe("awaiting_change_confirmation");
    if (t.pending?.kind !== "change") throw new Error();
    expect(t.pending.error).toMatch(/Confirm the new quantity \(30\)/);
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm", confirmedValue: "30" });
    expect(await colgate(docs, doc.id)).toBe(30);
    expect(t.state).toBe("awaiting_approval");
    if (t.pending?.kind !== "approval") throw new Error();
    expect(t.pending.documents[0].revision).toBeGreaterThan(offered);
    expect(t.documents[0].done).toContain('changed: Set quantity to "30"');
    // Approving with the revision shown before the correction is refused.
    expect(await code(a.approve(t.id, { revision: t.revision, documents: [{ batchId: doc.id, revision: offered }] }))).toBe("STALE_REVISION");
  });

  it("the Stage B misheard phrasing must be retyped (possible '30 for' → '34')", async () => {
    const { a, doc, t: t0 } = await atApproval();
    const t = await a.correct(t0.id, { revision: t0.revision, batchId: doc.id, text: "change colgate quantity to 34 raju general store" });
    if (t.pending?.kind !== "change") throw new Error(t.state);
    expect(t.pending.valueCheck).toMatchObject({ value: "34", mustRetype: true });
    expect(t.pending.reasons[0]).toMatch(/No "for" was heard between 34/);
  });

  it.each([
    ["an invalid quantity", "Set Colgate quantity to -3 for Raju General Store", /must be a plain number|greater than zero/],
    ["an unsupported request", "Create an invoice for Raju General Store", /Invoices, payments, credit and posting are not handled/],
    ["an unknown product", "Change Surf Excel quantity to 5 for Raju General Store", /not on the order for Raju General Store/],
  ])("%s changes nothing and the task stays at approval with the reason shown", async (_, text, reason) => {
    const { a, docs, doc, t: t0 } = await atApproval();
    const before = (await docs.view(doc.id)).batch.revision;
    const t = await a.correct(t0.id, { revision: t0.revision, batchId: doc.id, text });
    expect(t.state).toBe("awaiting_approval");
    expect(t.notice).toMatch(reason);
    expect(t.notice).toMatch(/Nothing was changed\.$/);
    expect((await docs.view(doc.id)).batch.revision).toBe(before);
  });

  it("an ambiguous retailer is asked back, not guessed", async () => {
    const out = fixture([{ name: "Raju General Store", rows: [row("Good Day 100g", "2")] }, { name: "Raju Traders", rows: [row("Good Day 100g", "3")] }]);
    const { a, doc, t: t0 } = await atApproval(out);
    const t = await a.correct(t0.id, { revision: t0.revision, batchId: doc.id, text: "Change Good Day quantity to 5 for Raju" });
    expect(t.state).toBe("awaiting_approval");
    expect(t.notice).toMatch(/matches more than one retailer.*Raju General Store; Raju Traders/);
  });

  it("a proposal made stale by an edit elsewhere is not applied; the document is re-checked", async () => {
    const { a, docs, doc, t: t0 } = await atApproval();
    let t = await a.correct(t0.id, { revision: t0.revision, batchId: doc.id, text: "Change Colgate quantity to 30 for Raju General Store" });
    const v = await docs.view(doc.id);
    const rowId = v.batch.review!.rows.find((r) => r.productName.value === "Colgate 100g")!.id;
    await docs.edit(doc.id, { op: "set_row_field", rowId, field: "quantity", status: "present", value: "12" }, v.batch.revision);
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm", confirmedValue: "30" });
    expect(await colgate(docs, doc.id)).toBe(12); // the stale proposal was not applied
    expect(t.log.some((l) => /^Not changed: The document changed after this change was proposed/.test(l.label))).toBe(true);
    expect(t.state).toBe("awaiting_approval");
  });

  it("refuses corrections for documents that are not part of the task or not under review", async () => {
    const { a, docs, doc, t: t0 } = await atApproval();
    expect(await code(a.correct(t0.id, { revision: t0.revision, batchId: "not-in-task", text: "Set Colgate quantity to 5" }))).toBe("VALIDATION_FAILED");
    const t = await a.approve(t0.id, { revision: t0.revision, documents: [{ batchId: doc.id, revision: (await docs.view(doc.id)).batch.revision }] });
    expect(t.state).toBe("completed");
    expect(await code(a.correct(t.id, { revision: t.revision, batchId: doc.id, text: "Set Colgate quantity to 5" }))).toBe("INVALID_TRANSITION");
  });
});

describe("Step 7 — approval stays explicit, per document, and re-checked", () => {
  it("a document with blocking issues is not offered and cannot be approved", async () => {
    const out = fixture([{ name: "Gupta Kirana", rows: [row("Parle-G 70g", null)] }]);
    const syn = new SyntheticExtractor();
    let n = 0;
    // First read: a slip with a missing quantity; second read: a clean synthetic slip.
    const ex: Extractor = { provider: "synthetic", model: null, demo: true, extract: async (i) => (++n === 1 ? (new FixtureExtractor(out) as Extractor).extract(i) : syn.extract(i)) };
    const { a, docs } = setup(dir, ex);
    const bad = await docs.upload({ bytes: PNG(11), originalName: "bad.png" });
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "good.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "question") throw new Error(t.state);
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "skip" });
    if (t.pending?.kind !== "approval") throw new Error(t.state);
    expect(t.pending.documents.map((d) => d.batchId)).not.toContain(bad.id);
    const rev = (await docs.view(bad.id)).batch.revision;
    expect(await code(a.approve(t.id, { revision: t.revision, documents: [{ batchId: bad.id, revision: rev }] }))).toBe("VALIDATION_FAILED");
    expect((await docs.view(bad.id)).orders).toHaveLength(0);
  });

  it("a blocking issue introduced after the review makes approval of that document fail; the other is approved", async () => {
    const { a, docs } = setup(dir);
    const d1 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "approval") throw new Error(t.state);
    const offer = t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision }));
    const v = await docs.view(d1.id);
    await docs.edit(d1.id, { op: "set_row_field", rowId: v.batch.review!.rows[0].id, field: "quantity", status: "missing", value: null }, v.batch.revision);
    t = await a.approve(t.id, { revision: t.revision, documents: offer });
    expect(t.documents.map((d) => d.status)).toEqual(["approval_failed", "approved"]);
    expect((await docs.view(d1.id)).orders).toHaveLength(0);
  });

  it("approval is not repeated: a replayed request and a later task create no second set of drafts", async () => {
    const { a, docs } = setup(dir);
    const d = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "approval") throw new Error(t.state);
    const body = { revision: t.revision, requestId: "approve-p2-0001", documents: t.pending.documents.map((x) => ({ batchId: x.batchId, revision: x.revision })) };
    const first = await a.approve(t.id, body);
    const again = await a.approve(t.id, body);
    expect(again.revision).toBe(first.revision);
    expect((await docs.view(d.id)).orders).toHaveLength(3);
    const t2 = await a.start({ text: ASK });
    expect(t2.documents[0]).toMatchObject({ status: "skipped", message: "Already has draft orders (approved earlier)." });
    expect((await docs.view(d.id)).orders).toHaveLength(3);
  });
});

describe("Step 8 — the final report covers every selected document", () => {
  it("reports read, corrected, approved, needs attention, failed and not selected — each with a link and source identity", async () => {
    const syn = new SyntheticExtractor();
    let n = 0;
    const ex: Extractor = { provider: "synthetic", model: null, demo: true, extract: async (i) => (++n === 3 ? Promise.reject(new Error("blurred")) : syn.extract(i)) };
    const { a, docs } = setup(dir, ex);
    const s02 = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    const s04 = await docs.upload({ bytes: SLIP("s04-missing-and-unclear.png"), originalName: "s04.png" });
    const s01 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const s03 = await docs.upload({ bytes: SLIP("s03-ambiguous-row.png"), originalName: "s03.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision, batchIds: [s02.id, s04.id, s01.id] }); // s03 not selected; s01 fails to read
    // s04: correct the unclear quantity, skip the missing unit.
    if (t.pending?.kind !== "question") throw new Error(t.state);
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "10" });
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm", confirmedValue: "10" });
    if (t.pending?.kind !== "question") throw new Error(t.state);
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "skip" });
    if (t.pending?.kind !== "approval") throw new Error(t.state);
    t = await a.approve(t.id, { revision: t.revision, documents: t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision })) });
    expect(t.state).toBe("partially_completed");
    const rows = t.outcome!.documents!;
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName["s02.png"]).toMatchObject({ result: "approved", read: true, corrections: 0, link: `/retailers/documents/${s02.id}`, reason: null });
    expect(byName["s02.png"].orderIds).toHaveLength(3);
    expect(byName["s04.png"]).toMatchObject({ result: "needs_attention", read: true, corrections: 1, orderIds: [], reason: expect.stringMatching(/Unit is missing/) });
    expect(byName["s01.png"]).toMatchObject({ result: "failed", read: false, reason: expect.stringMatching(/Extraction failed unexpectedly/) });
    expect(byName["s03.png"]).toMatchObject({ result: "not_selected", read: false, reason: "Not selected for this task." });
    // Source identity: every draft points back to its document.
    for (const o of (await docs.view(s02.id)).orders) expect(o.source.batchId).toBe(s02.id);
    expect((await docs.view(s03.id)).batch.status).toBe("uploaded");
  });
});
