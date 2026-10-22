import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_STATES, canTransition, dayIn, transition, type AgentTask } from "@/domain/agent";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { DisabledExtractor } from "../extractors/disabled";
import { FixtureExtractor } from "../extractors/fixture";
import { SyntheticExtractor } from "../extractors/synthetic";
import type { Extractor } from "../ports";
import { BatchService, ServiceError } from "../service";
import { MockSpeechToText, RuleBasedInterpreter } from "../voice/offline";
import { AgentService, type AgentTaskView } from "./orchestrator";
import { callTool, ToolRejectedError } from "./tools";

/**
 * Phase 1 deterministic agent (D-034). Synthetic slips (eval/synthetic) and fixture
 * extractors only; temporary storage; no network.
 */

const ASK = "Process today's distributor slips and prepare draft orders for each retailer.";
const SLIP = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), "eval/synthetic/images", name)));
const A = { userId: "anita", orgId: "org-a" };
const A2 = { userId: "arjun", orgId: "org-a" };
const B = { userId: "bharat", orgId: "org-b" };

let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-agent-"));
  clock = new Date("2026-10-22T05:00:00Z"); // 10:30 in India
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(extractor: Extractor = new SyntheticExtractor()) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const batches = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo,
    extractor,
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
  const agent = new AgentService({ batches, repo, interpreter: new RuleBasedInterpreter(), now: () => clock });
  return { repo, batches, agent, a: agent.forActor(A), a2: agent.forActor(A2), b: agent.forActor(B), docs: batches.forActor(A) };
}

async function code(p: Promise<unknown>) {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
}

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string | null) => ({ product_name: f(name), quantity: f(qty), unit: f("pcs"), selling_rate: f(null), discount_or_scheme: f(null) });
/** Two retailers; Parle-G has no quantity (a blocking issue the agent must ask about). */
const MISSING_QTY: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Gupta Kirana"), delivery_date_or_instructions: f(null), rows: [row("Parle-G 70g", null), row("Tata Salt 1kg", "20")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

describe("state machine (pure)", () => {
  it("allows only the defined transitions", () => {
    expect(canTransition("awaiting_plan_confirmation", "executing")).toBe(true);
    expect(canTransition("interpreting", "approving")).toBe(false);
    // Phase 2: awaiting approval → executing is allowed (recover one document / typed correction);
    // skipping back to gathering or straight to completion of a different kind stays forbidden.
    expect(canTransition("awaiting_approval", "executing")).toBe(true);
    expect(canTransition("awaiting_approval", "gathering")).toBe(false);
    expect(canTransition("awaiting_approval", "interpreting")).toBe(false);
    expect(canTransition("awaiting_plan_confirmation", "approving")).toBe(false);
    expect(canTransition("executing", "approving")).toBe(false);
    expect(canTransition("completed", "gathering")).toBe(false);
    expect(canTransition("cancelled", "gathering")).toBe(false);
    for (const s of AGENT_STATES) expect(canTransition(s, s)).toBe(false);
    const t = { state: "interpreting", log: [] } as unknown as AgentTask;
    expect(() => transition(t, "approving", "now")).toThrow(/cannot move/);
    expect(transition(t, "gathering", "now").log[0].label).toBe("interpreting → gathering");
  });

  it("'today' is the employee's day in India, not UTC", () => {
    expect(dayIn("2026-10-21T19:00:00Z", "Asia/Kolkata")).toBe("2026-10-22");
    expect(dayIn("2026-10-21T18:00:00Z", "Asia/Kolkata")).toBe("2026-10-21");
  });
});

describe("happy path: two synthetic slips, four retailers, four separate drafts", () => {
  it("plans, reads, checks, waits for approval, then reports only what the backend confirmed", async () => {
    const { a, docs } = setup();
    const s01 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const s02 = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });

    let t = await a.start({ text: ASK, requestId: "start-0001" });
    expect(t.state).toBe("awaiting_plan_confirmation");
    expect(t.documents.map((d) => [d.name, d.status, d.needsReading])).toEqual([
      ["s01.png", "pending", true],
      ["s02.png", "pending", true],
    ]);
    expect(t.pending).toMatchObject({ kind: "plan", paidExtraction: false, extractionEnabled: true });
    if (t.pending?.kind !== "plan") throw new Error();
    expect(t.pending.steps[0]).toMatch(/Read 2 document\(s\) .* synthetic reader \(offline, no cost\)/);
    expect(t.pending.steps.at(-1)).toMatch(/one per retailer, never combined/);
    // Nothing happened to the documents yet.
    expect((await docs.view(s01.id)).batch.status).toBe("uploaded");

    t = await a.confirmPlan(t.id, { revision: t.revision, requestId: "plan-0001" });
    expect(t.state).toBe("awaiting_approval");
    expect(t.documents.map((d) => [d.name, d.status, d.retailers.map((r) => r.name)])).toEqual([
      ["s01.png", "ready", ["Shree Ganesh Kirana"]],
      ["s02.png", "ready", ["Annapurna Stores", "Raju General Store", "New Bharat Kirana"]],
    ]);
    expect((await docs.view(s02.id)).orders).toHaveLength(0); // not approved yet

    if (t.pending?.kind !== "approval") throw new Error();
    t = await a.approve(t.id, { revision: t.revision, requestId: "approve-0001", documents: t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision })) });
    expect(t.state).toBe("completed");
    const v1 = await docs.view(s01.id);
    const v2 = await docs.view(s02.id);
    expect(v1.orders.map((o) => o.header.partyName)).toEqual(["Shree Ganesh Kirana"]);
    expect(v2.orders.map((o) => o.header.partyName)).toEqual(["Annapurna Stores", "Raju General Store", "New Bharat Kirana"]);
    expect(t.documents.map((d) => d.orderIds.length)).toEqual([1, 3]);
    expect(t.outcome?.approved).toEqual(["s01.png: 1 draft order(s) created, one per retailer.", "s02.png: 3 draft order(s) created, one per retailer."]);
  });
});

describe("clarification through the shared action layer", () => {
  async function toQuestion() {
    const env = setup(new FixtureExtractor(MISSING_QTY));
    const doc = await env.docs.upload({ bytes: PNG(1), originalName: "slip.png" });
    let t = await env.a.start({ text: ASK });
    t = await env.a.confirmPlan(t.id, { revision: t.revision });
    return { ...env, doc, t };
  }

  it("asks for the missing quantity, proposes it, needs the exact number confirmed, then offers approval", async () => {
    const { a, docs, doc, t: asked } = await toQuestion();
    expect(asked.state).toBe("awaiting_clarification");
    if (asked.pending?.kind !== "question") throw new Error();
    expect(asked.pending.question.text).toMatch(/^slip\.png — Gupta Kirana: .*Parle-G 70g.* Say the number, or "skip"/);

    // Invalid answers are refused and asked again.
    let t = await a.answer(asked.id, { revision: asked.revision, questionId: asked.pending.question.id, answer: "lots" });
    expect(t.state).toBe("awaiting_clarification");
    if (t.pending?.kind !== "question") throw new Error();
    expect(t.pending.question.error).toBe("Please answer with one number, e.g. 12.");
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "0" });
    if (t.pending?.kind !== "question") throw new Error();
    expect(t.pending.question.error).toMatch(/greater than zero/);

    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "twelve" });
    expect(t.state).toBe("awaiting_change_confirmation");
    if (t.pending?.kind !== "change") throw new Error();
    expect(t.pending.question).toBe('Change the quantity of "Parle-G 70g" for Gupta Kirana from missing to "12"?');
    expect(t.pending.valueCheck).toMatchObject({ field: "quantity", value: "12" });
    expect((await docs.view(doc.id)).batch.review!.rows[0].quantity.value).toBeNull(); // nothing applied yet

    // Without the exact number the server refuses (D-033); the task keeps waiting.
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm" });
    expect(t.state).toBe("awaiting_change_confirmation");
    if (t.pending?.kind !== "change") throw new Error();
    expect(t.pending.error).toMatch(/Confirm the new quantity \(12\)/);

    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm", confirmedValue: "12" });
    expect((await docs.view(doc.id)).batch.review!.rows[0].quantity.value).toBe(12);
    expect(t.state).toBe("awaiting_approval");
    expect(t.documents[0].retailers.map((r) => r.name)).toEqual(["Gupta Kirana", "Raju General Store"]);
  });

  it("'skip' leaves the item for manual review and nothing is approved for that document", async () => {
    const { a, docs, doc, t: asked } = await toQuestion();
    if (asked.pending?.kind !== "question") throw new Error();
    const t = await a.answer(asked.id, { revision: asked.revision, questionId: asked.pending.question.id, answer: "skip" });
    expect(t.state).toBe("partially_completed");
    expect(t.outcome?.manualReview[0]).toMatch(/^slip\.png: .*Parle-G 70g/);
    expect((await docs.view(doc.id)).orders).toHaveLength(0);
  });

  it("declining a proposed change rejects it and leaves the item for manual review", async () => {
    const { a, repo, t: asked } = await toQuestion();
    if (asked.pending?.kind !== "question") throw new Error();
    let t = await a.answer(asked.id, { revision: asked.revision, questionId: asked.pending.question.id, answer: "5" });
    if (t.pending?.kind !== "change") throw new Error();
    const proposalId = t.pending.proposalId;
    t = await a.decideChange(t.id, { revision: t.revision, decision: "decline" });
    expect((await repo.getProposal(proposalId))?.status).toBe("rejected");
    expect(t.state).toBe("partially_completed");
  });
});

describe("extraction is never paid or forced without permission", () => {
  it("with reading disabled (the default) documents are listed for manual entry and not modified", async () => {
    const { a, docs } = setup(new DisabledExtractor());
    const d = await docs.upload({ bytes: PNG(2), originalName: "real-looking.png" });
    let t = await a.start({ text: ASK });
    if (t.pending?.kind !== "plan") throw new Error();
    expect(t.pending.steps[0]).toMatch(/automatic reading is turned off/);
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.state).toBe("partially_completed");
    expect(t.documents[0]).toMatchObject({ status: "needs_manual_entry" });
    expect((await docs.view(d.id)).batch.status).toBe("uploaded"); // the agent did not mark it failed
  });

  it("a paid extractor is used only when the plan confirmation explicitly allows it", async () => {
    let calls = 0;
    const paid: Extractor = { provider: "gemini", model: "test", demo: false, extract: async () => (calls++, MISSING_QTY) };
    const { a, docs } = setup(paid);
    await docs.upload({ bytes: PNG(3), originalName: "x.png" });
    let t = await a.start({ text: ASK });
    expect(t.pending).toMatchObject({ kind: "plan", paidExtraction: true });
    if (t.pending?.kind !== "plan") throw new Error();
    expect(t.pending.steps[0]).toMatch(/PAID external service/);
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(calls).toBe(0);
    expect(t.documents[0].message).toMatch(/paid external service and you did not allow/);

    t = await a.retry(t.id, { revision: t.revision });
    expect(t.state).toBe("awaiting_plan_confirmation");
    t = await a.confirmPlan(t.id, { revision: t.revision, allowPaidExtraction: true });
    expect(calls).toBe(1);
    expect(t.state).toBe("awaiting_clarification");
  });
});

describe("scope clarification", () => {
  it("asks before including earlier documents; 'no' finishes without doing anything", async () => {
    const { a, docs } = setup();
    clock = new Date("2026-10-20T05:00:00Z");
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "old.png" });
    clock = new Date("2026-10-22T05:00:00Z");
    let t = await a.start({ text: ASK });
    expect(t.state).toBe("awaiting_clarification");
    if (t.pending?.kind !== "question") throw new Error();
    expect(t.pending.question.text).toMatch(/No documents were uploaded today \(2026-10-22\)\. 1 earlier document\(s\) are still waiting/);
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "maybe" });
    if (t.pending?.kind !== "question") throw new Error();
    expect(t.pending.question.error).toBe('Please answer "yes" or "no".');
    const yes = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "yes" });
    expect(yes.state).toBe("awaiting_plan_confirmation");
    expect(yes.documents.map((d) => d.name)).toEqual(["old.png"]);
  });

  it("with nothing uploaded at all, it completes and says so", async () => {
    const { a } = setup();
    const t = await a.start({ text: ASK });
    expect(t.state).toBe("completed");
    expect(t.outcome?.summary).toBe("No documents to process for 2026-10-22.");
  });
});

describe("reliability", () => {
  it("stale revisions are refused and leave the task unchanged; retried requests act once", async () => {
    const { a, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t0 = await a.start({ text: ASK, requestId: "start-0002" });
    expect((await a.start({ text: ASK, requestId: "start-0002" })).id).toBe(t0.id); // same task, not a second one
    expect(await code(a.confirmPlan(t0.id, { revision: t0.revision - 1 }))).toBe("STALE_REVISION");
    expect((await a.get(t0.id)).revision).toBe(t0.revision);

    let t = await a.confirmPlan(t0.id, { revision: t0.revision, requestId: "plan-0002" });
    const again = await a.confirmPlan(t0.id, { revision: t0.revision, requestId: "plan-0002" });
    expect(again.revision).toBe(t.revision); // replay: nothing executed twice
    if (t.pending?.kind !== "approval") throw new Error();
    const docsArg = t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision }));
    t = await a.approve(t.id, { revision: t.revision, requestId: "approve-0002", documents: docsArg });
    await a.approve(t.id, { revision: t.revision, requestId: "approve-0002", documents: docsArg });
    expect((await docs.list()).flatMap((b) => b.population?.orderIds ?? [])).toHaveLength(1);
  });

  it("two concurrent confirmations with the same revision: only one runs", async () => {
    const { a, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    const results = await Promise.allSettled([a.confirmPlan(t.id, { revision: t.revision }), a.confirmPlan(t.id, { revision: t.revision })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.code).toBe("STALE_REVISION");
  });

  it("only one active task per user", async () => {
    const { a, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await a.start({ text: ASK });
    expect(await code(a.start({ text: ASK }))).toBe("TASK_ACTIVE");
  });

  it("a document that changed after it was shown is not approved; the other is; retry finishes the job", async () => {
    const { a, docs } = setup();
    const s01 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "approval") throw new Error();
    const offer = t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision }));
    // Someone edits s01 in the review screen after the agent showed it.
    const v = await docs.view(s01.id);
    await docs.edit(s01.id, { op: "set_row_field", rowId: v.batch.review!.rows[0].id, field: "quantity", status: "present", value: "7" }, v.batch.revision);

    t = await a.approve(t.id, { revision: t.revision, documents: offer });
    expect(t.state).toBe("partially_completed");
    expect(t.documents.map((d) => d.status)).toEqual(["approval_failed", "approved"]);
    expect(t.outcome?.failed[0]).toMatch(/^s01\.png: .*changed/);
    expect((await docs.view(s01.id)).orders).toHaveLength(0);

    t = await a.retry(t.id, { revision: t.revision });
    expect(t.state).toBe("awaiting_plan_confirmation");
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "approval") throw new Error();
    expect(t.pending.documents.map((d) => d.name)).toEqual(["s01.png"]); // s02 is not approved twice
    t = await a.approve(t.id, { revision: t.revision, documents: t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision })) });
    expect(t.state).toBe("completed");
    expect((await docs.view(s01.id)).orders).toHaveLength(1);
  });

  it("a task interrupted while working (server stopped) can be retried from its saved state", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    const stored = (await repo.getAgentTask(t.id))!;
    await repo.saveAgentTask({ ...stored, state: "executing", lease: { until: "2026-10-22T04:00:00Z" }, revision: stored.revision + 1 }, stored.revision);
    const seen = await a.get(t.id);
    expect(seen.interrupted).toBe(true);
    expect(seen.label).toBe("Interrupted — retry to continue");
    const other = await a.start({ text: ASK }); // an interrupted task does not block a new one
    expect(other.id).not.toBe(t.id);
    // …but it cannot be revived while that new task is active (one active task per user, P-037).
    expect(await code(a.retry(t.id, {}))).toBe("TASK_ACTIVE");
    await a.cancel(other.id);
    const retried = await a.retry(t.id, {});
    expect(retried.state).toBe("awaiting_plan_confirmation");
    expect(retried.log.some((l) => l.label === "executing → failed" && l.detail?.includes("interrupted"))).toBe(true);
  });

  it("cancelling withdraws an open proposal, is idempotent, and blocks further steps", async () => {
    const { a, repo, docs } = setup(new FixtureExtractor(MISSING_QTY));
    const doc = await docs.upload({ bytes: PNG(4), originalName: "slip.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "question") throw new Error();
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "12" });
    if (t.pending?.kind !== "change") throw new Error();
    const proposalId = t.pending.proposalId;
    const c = await a.cancel(t.id);
    expect(c.state).toBe("cancelled");
    expect((await repo.getProposal(proposalId))?.status).toBe("rejected");
    expect((await a.cancel(t.id)).revision).toBe(c.revision);
    expect(await code(a.decideChange(t.id, { revision: c.revision, decision: "confirm", confirmedValue: "12" }))).toBe("INVALID_TRANSITION");
    expect((await docs.view(doc.id)).batch.review!.rows[0].quantity.value).toBeNull();
  });
});

describe("authorization and tools", () => {
  it("another user or organisation cannot see or act on the task", async () => {
    const { a, a2, b, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    for (const other of [a2, b]) {
      expect(await code(other.get(t.id))).toBe("NOT_FOUND");
      expect(await code(other.confirmPlan(t.id, { revision: t.revision }))).toBe("NOT_FOUND");
      expect(await code(other.cancel(t.id))).toBe("NOT_FOUND");
    }
  });

  it("an organisation's task only gathers its own documents", async () => {
    const { a, b, batches } = setup();
    await batches.forActor(B).upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "theirs.png" });
    expect((await a.start({ text: ASK })).outcome?.summary).toBe("No documents to process for 2026-10-22.");
    expect((await b.start({ text: ASK })).documents.map((d) => d.name)).toEqual(["theirs.png"]);
  });

  it("refuses unknown tools, malformed arguments and ids the task was never given", async () => {
    const { batches, docs, a, repo } = setup();
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = (await repo.getAgentTask((await a.start({ text: ASK })).id))!;
    const api = batches.forActor(A);
    await expect(callTool(api, t, "delete_everything", {})).rejects.toBeInstanceOf(ToolRejectedError);
    await expect(callTool(api, t, "read_document", { batchId: d.id, extra: 1 })).rejects.toThrow(/Invalid arguments/);
    await expect(callTool(api, t, "read_document", { batchId: "invented-id" })).rejects.toThrow(/never given/);
    await expect(callTool(api, t, "propose_change", { batchId: d.id, action: { action: "update_order_line", product: "Colgate", field: "quantity", new_value: "5" }, requestId: "agent-test-1" })).rejects.toThrow(/Invalid arguments/);
    await expect(callTool(api, t, "approve_document", { batchId: d.id, revision: "latest" })).rejects.toThrow(/Invalid arguments/);
    // A known id of another organisation is still refused by the service (org scoping).
    const other = batches.forActor(B);
    const r = await callTool(other, t, "read_document", { batchId: d.id });
    expect(r).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});

describe("intent, voice and audit", () => {
  it("a request that is not a task is reported, not executed", async () => {
    const { a } = setup();
    const t = await a.start({ text: "Change Colgate quantity to 30 for Raju General Store" });
    expect(t.state).toBe("failed");
    expect(t.outcome?.summary).toMatch(/^Not started: That is a change to one document/);
    expect(await code(a.retry(t.id, { revision: t.revision }))).toBe("INVALID_TRANSITION");
  });

  it("starts from a voice transcription (mock provider) and records the channel", async () => {
    const { a, batches, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const tr = await batches.forActor(A).transcribe({ audio: textAsWav(ASK) });
    const t = await a.start({ transcriptionId: tr.id });
    expect(t.input).toMatchObject({ via: "voice", transcriptionId: tr.id, text: ASK });
    expect(t.state).toBe("awaiting_plan_confirmation");
  });

  it("audits task start, every transition and every tool call, with documents correlated", async () => {
    const { a, docs, repo } = setup();
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    const events = await repo.listAuditEvents({ entityId: t.id });
    expect(events[0]).toMatchObject({ action: "agent_task_started", entity: { type: "agent_task", id: t.id } });
    expect(events.filter((e) => e.action === "agent_state_changed").map((e) => (e.after as { to: string }).to)).toEqual(["gathering", "planning", "awaiting_plan_confirmation", "executing", "awaiting_approval"]);
    expect(events.filter((e) => e.action === "agent_tool_called").map((e) => (e.after as { tool: string }).tool)).toEqual(["list_documents", "extract_document", "read_document"]);
    // Tool calls on a document also show in that document's own audit trail.
    expect((await docs.audit(d.id)).some((e) => e.action === "agent_tool_called" && (e.after as { tool: string }).tool === "extract_document")).toBe(true);
  });
});

/** Type check helper: the view never exposes internal bookkeeping. */
export type _ViewHasNoInternals = AgentTaskView extends { knownIds: unknown } ? never : true;
