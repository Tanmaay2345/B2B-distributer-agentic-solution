import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isActiveTask } from "@/domain/agent";
import type { Actor } from "@/domain/types";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { SyntheticExtractor } from "../extractors/synthetic";
import type { Extractor } from "../ports";
import { BatchService, ServiceError } from "../service";
import { RuleBasedInterpreter } from "../voice/offline";
import { AgentService } from "./orchestrator";

/**
 * Regression tests for the Phase 1 audit defects (DESIGN.md P-035, P-036):
 *   P1 — two simultaneous starts created two active tasks for one user.
 *   P2 — cancelling while a document was being read reported "Nothing further was done".
 * Real services, real JSON storage, synthetic slips; extraction and approval are held at a
 * gate so the timing is deterministic. No network.
 */

const ASK = "Process today's distributor slips and prepare draft orders for each retailer.";
const SLIP = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), "eval/synthetic/images", name)));
const A = { userId: "anita", orgId: "org-a" };
const A2 = { userId: "arjun", orgId: "org-a" };
const B = { userId: "bharat", orgId: "org-b" };

let dir: string;
const clock = new Date("2026-10-22T05:00:00Z");
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-agent-cc-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  return { open, opened, reached, entered };
}

/** Approval held at a gate on the first document approved (to cancel while approving). */
class GatedApprovalService extends BatchService {
  approvalGate: ReturnType<typeof gate> | null = null;
  async confirm(actor: Actor, batchId: string, revision: number) {
    const g = this.approvalGate;
    if (g) {
      this.approvalGate = null;
      g.entered();
      await g.opened;
    }
    return super.confirm(actor, batchId, revision);
  }
}

function setup(extractor: Extractor = new SyntheticExtractor()) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const batches = new GatedApprovalService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, interpreter: new RuleBasedInterpreter(), now: () => clock });
  const agent = new AgentService({ batches, repo, interpreter: new RuleBasedInterpreter(), now: () => clock });
  return { repo, batches, agent, a: agent.forActor(A), a2: agent.forActor(A2), b: agent.forActor(B), docs: batches.forActor(A), docsB: batches.forActor(B) };
}

/** An extractor that waits at a gate on its first call (to cancel while a document is being read). */
function gatedExtractor() {
  const syn = new SyntheticExtractor();
  const g = gate();
  let calls = 0;
  const extractor: Extractor = {
    provider: "synthetic",
    model: null,
    demo: true,
    extract: async (input) => {
      calls++;
      if (calls === 1) {
        g.entered();
        await g.opened;
      }
      return syn.extract(input);
    },
  };
  return { extractor, gate: g, calls: () => calls };
}

async function settle<T>(p: Promise<T>) {
  try {
    return { ok: true as const, value: await p };
  } catch (e) {
    return { ok: false as const, code: e instanceof ServiceError ? e.code : String(e), details: e instanceof ServiceError ? e.details : {} };
  }
}

describe("P1: one active task per user, enforced atomically", () => {
  it("two simultaneous starts: exactly one succeeds, the other gets TASK_ACTIVE naming the winner", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const results = await Promise.all([settle(a.start({ text: ASK })), settle(a.start({ text: ASK }))]);
    const ok = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    const winner = (ok[0] as { value: { id: string } }).value;
    expect(refused[0]).toMatchObject({ code: "TASK_ACTIVE", details: { taskId: winner.id } });

    // Exactly one task, intact, and exactly one "started" audit event — the refused request left nothing behind.
    const tasks = await repo.listAgentTasks(A.orgId, A.userId);
    expect(tasks.map((t) => t.id)).toEqual([winner.id]);
    expect(tasks[0].state).toBe("awaiting_plan_confirmation");
    const started = (await repo.listAuditEvents({})).filter((e) => e.action === "agent_task_started");
    expect(started).toHaveLength(1);
    expect(started[0].entity.id).toBe(winner.id);
  });

  it("five simultaneous starts: still exactly one active task", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const results = await Promise.all(Array.from({ length: 5 }, () => settle(a.start({ text: ASK }))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === "TASK_ACTIVE")).toBe(true);
    expect((await repo.listAgentTasks(A.orgId, A.userId)).filter((t) => isActiveTask(t, clock))).toHaveLength(1);
  });

  it("a simultaneous retry of the same start (same requestId) returns the same task instead of an error", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const [x, y] = await Promise.all([a.start({ text: ASK, requestId: "same-start-01" }), a.start({ text: ASK, requestId: "same-start-01" })]);
    expect(x.id).toBe(y.id);
    expect(await repo.listAgentTasks(A.orgId, A.userId)).toHaveLength(1);
  });

  it("the storage itself refuses a second active insert (no reliance on a check before it)", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = (await repo.getAgentTask((await a.start({ text: ASK })).id))!;
    const copy = { ...t, id: "another-task-id", revision: 0 };
    expect(await repo.insertAgentTask(copy, [], null, clock)).toEqual({ ok: false, reason: "active", activeTaskId: t.id });
    expect(await repo.getAgentTask("another-task-id")).toBeNull();
  });

  it("different users (same or other organisation) start independently", async () => {
    const { a, a2, b, repo, docs, docsB } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docsB.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "theirs.png" });
    const results = await Promise.all([settle(a.start({ text: ASK })), settle(a2.start({ text: ASK })), settle(b.start({ text: ASK }))]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await repo.listAgentTasks(A.orgId, A.userId)).toHaveLength(1);
    expect(await repo.listAgentTasks(A2.orgId, A2.userId)).toHaveLength(1);
    expect(await repo.listAgentTasks(B.orgId, B.userId)).toHaveLength(1);
    // Org isolation still holds: org B's task only sees org B's document.
    const tb = (results[2] as { value: { documents: { name: string }[] } }).value;
    expect(tb.documents.map((d) => d.name)).toEqual(["theirs.png"]);
  });

  it("a subsequent start succeeds once the active task is cancelled or finished, and an interrupted task does not block", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const first = await a.start({ text: ASK });
    expect((await settle(a.start({ text: ASK }))).ok).toBe(false);
    await a.cancel(first.id);
    const second = await a.start({ text: ASK });
    expect(second.id).not.toBe(first.id);

    // Finished (not a task → failed immediately) does not block either.
    await a.cancel(second.id);
    const notTask = await a.start({ text: "hello there" });
    expect(notTask.state).toBe("failed");
    const third = await a.start({ text: ASK });
    expect(third.state).toBe("awaiting_plan_confirmation");

    // An interrupted task (working, lease expired) frees the slot.
    const stored = (await repo.getAgentTask(third.id))!;
    await repo.saveAgentTask({ ...stored, state: "executing", lease: { until: "2026-10-22T04:00:00Z" }, revision: stored.revision + 1 }, stored.revision);
    expect((await a.start({ text: ASK })).state).toBe("awaiting_plan_confirmation");
  });

  it("isActiveTask: waiting and working-with-lease are active; finished and interrupted are not", () => {
    const lease = { until: "2026-10-22T06:00:00Z" };
    expect(isActiveTask({ state: "awaiting_approval", lease: null }, clock)).toBe(true);
    expect(isActiveTask({ state: "executing", lease }, clock)).toBe(true);
    expect(isActiveTask({ state: "executing", lease: { until: "2026-10-22T04:59:59Z" } }, clock)).toBe(false);
    expect(isActiveTask({ state: "completed", lease: null }, clock)).toBe(false);
    expect(isActiveTask({ state: "cancelled", lease: null }, clock)).toBe(false);
  });
});

describe("P2: cancelling reports what was actually done", () => {
  it("cancel while a document is being read: the read completes, nothing new starts, and the outcome says so", async () => {
    const { extractor, gate: g, calls } = gatedExtractor();
    const { a, repo, docs } = setup(extractor);
    const d1 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const d2 = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    const t = await a.start({ text: ASK });

    const working = a.confirmPlan(t.id, { revision: t.revision }); // starts reading s01, held at the gate
    await g.reached;

    // The cancel request is recorded; it does not pretend the task is already cancelled.
    const requested = await a.cancel(t.id);
    expect(requested.state).toBe("executing");
    expect(requested.cancelRequested).toMatchObject({ by: A.userId });
    expect(requested.label).toBe("Cancelling — the current step finishes, then the task stops");
    expect((await a.cancel(t.id)).revision).toBe(requested.revision); // repeated cancel: no change

    g.open();
    const final = await working; // the working request closes the task itself
    expect(final.state).toBe("cancelled");
    expect(final.outcome?.summary).toBe("Cancelled. Completed before stopping: s01.png: read (now in review). Not done: s01.png: not checked; s02.png: not read.");
    expect(final.documents.map((d) => [d.name, d.needsReading, d.done])).toEqual([
      ["s01.png", false, ["read (now in review)"]],
      ["s02.png", true, []],
    ]);

    // Stored task, documents and audit agree with the report.
    const stored = (await repo.getAgentTask(t.id))!;
    expect(stored.state).toBe("cancelled");
    expect(stored.outcome).toEqual(final.outcome);
    expect((await docs.view(d1.id)).batch.status).toBe("in_review"); // the completed read is kept, not rolled back
    expect((await docs.view(d2.id)).batch.status).toBe("uploaded"); // nothing new started
    expect(calls()).toBe(1);
    const events = await repo.listAuditEvents({ entityId: t.id });
    const actions = events.map((e) => (e.action === "agent_tool_called" ? `tool:${(e.after as { tool: string }).tool}` : e.action === "agent_state_changed" ? `→${(e.after as { to: string }).to}` : e.action));
    const fromCancel = actions.slice(actions.indexOf("agent_cancel_requested"));
    expect(fromCancel).toEqual(["agent_cancel_requested", "tool:extract_document", "→cancelled"]);
    expect(events.find((e) => e.action === "agent_state_changed" && (e.after as { to: string }).to === "cancelled")?.after).toMatchObject({ detail: "cancel requested while working" });
  });

  it("cancel while approving: the document in progress is approved and reported; the next one is not started", async () => {
    const { a, batches, docs } = setup();
    const d1 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const d2 = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "approval") throw new Error("expected approval");
    const g = gate();
    batches.approvalGate = g;
    const approving = a.approve(t.id, { revision: t.revision, documents: t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision })) });
    await g.reached;
    const requested = await a.cancel(t.id);
    expect(requested.state).toBe("approving");
    g.open();
    const final = await approving;
    expect(final.state).toBe("cancelled");
    expect(final.outcome?.summary).toBe(
      "Cancelled. Completed before stopping: s01.png: read (now in review); s01.png: 1 draft order(s) created; s02.png: read (now in review). Not done: s02.png: ready but not approved.",
    );
    expect(final.outcome?.approved).toEqual(["s01.png: 1 draft order(s) created, one per retailer."]);
    expect((await docs.view(d1.id)).orders).toHaveLength(1);
    expect((await docs.view(d2.id)).orders).toHaveLength(0);
  });

  it("cancel while waiting lists the work already done (a confirmed change), not 'nothing'", async () => {
    const { a, docs } = setup();
    const d = await docs.upload({ bytes: SLIP("s04-missing-and-unclear.png"), originalName: "s04.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "question") throw new Error("expected a question");
    t = await a.answer(t.id, { revision: t.revision, questionId: t.pending.question.id, answer: "10" });
    if (t.pending?.kind !== "change") throw new Error("expected a change");
    t = await a.decideChange(t.id, { revision: t.revision, decision: "confirm", confirmedValue: "10" });
    expect(t.state).toBe("awaiting_clarification");
    const c = await a.cancel(t.id);
    expect(c.state).toBe("cancelled");
    expect(c.outcome?.summary).toMatch(/^Cancelled\. Completed before stopping: s04\.png: read \(now in review\); s04\.png: changed: Set quantity to "10"\. Not done: s04\.png: /);
    expect((await docs.view(d.id)).batch.review!.rows.some((r) => r.quantity.value === 10)).toBe(true); // the change is kept
  });

  it("with nothing done, the outcome says the task changed nothing", async () => {
    const { a, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    expect((await a.cancel(t.id)).outcome?.summary).toBe("Cancelled. This task did not change anything. Not done: s01.png: not read.");
  });

  it("a cancel that arrives after the work finished is refused and the real result stands", async () => {
    const { a, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    if (t.pending?.kind !== "approval") throw new Error();
    t = await a.approve(t.id, { revision: t.revision, documents: t.pending.documents.map((d) => ({ batchId: d.batchId, revision: d.revision })) });
    expect(t.state).toBe("completed");
    expect((await settle(a.cancel(t.id))).ok).toBe(false);
    expect((await a.get(t.id)).state).toBe("completed");
  });

  it("an interrupted task is reconciled with the documents' real state before it is cancelled", async () => {
    const { a, repo, docs } = setup();
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    // The server read the document, then stopped before saving the task.
    await docs.runExtraction(d.id);
    const stored = (await repo.getAgentTask(t.id))!;
    await repo.saveAgentTask({ ...stored, state: "executing", pending: null, lease: { until: "2026-10-22T04:00:00Z" }, revision: stored.revision + 1 }, stored.revision);
    const c = await a.cancel(t.id);
    expect(c.state).toBe("cancelled");
    expect(c.outcome?.summary).toBe("Cancelled. Completed before stopping: s01.png: read (now in review; finished before the server stopped). Not done: s01.png: not checked.");
  });

  it("an interrupted task with a pending cancellation can only be cancelled, not retried", async () => {
    const { extractor, gate: g } = gatedExtractor();
    const { a, repo, docs } = setup(extractor);
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    const working = settle(a.confirmPlan(t.id, { revision: t.revision }));
    await g.reached;
    await a.cancel(t.id);
    // Simulate the worker dying: its lease expires without it ever saving again.
    const stored = (await repo.getAgentTask(t.id))!;
    await repo.saveAgentTask({ ...stored, lease: { until: "2026-10-22T04:00:00Z" }, revision: stored.revision + 1 }, stored.revision);
    expect((await a.get(t.id)).label).toBe("Interrupted while cancelling — cancel again to close it");
    expect((await settle(a.retry(t.id, {}))).ok).toBe(false);
    const closed = await a.cancel(t.id);
    expect(closed.state).toBe("cancelled");
    g.open();
    expect(await working).toMatchObject({ ok: false, code: "CONFLICT" }); // the late worker cannot overwrite the closed task
    expect((await a.get(t.id)).state).toBe("cancelled");
  });
});

describe("found in final verification (P-037): the one-active-task rule on every write, lease renewal, cancel log", () => {
  it("retrying an old task while another task is active is refused and changes nothing (was: 2 active tasks)", async () => {
    const failing: Extractor = { provider: "synthetic", model: null, demo: true, extract: async () => { throw new Error("unreadable"); } };
    const { a, repo, docs } = setup(failing);
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    let t1 = await a.start({ text: ASK });
    t1 = await a.confirmPlan(t1.id, { revision: t1.revision });
    expect(t1.state).toBe("failed");
    const t2 = await a.start({ text: ASK }); // allowed: t1 is finished
    const refused = await settle(a.retry(t1.id, { revision: t1.revision }));
    expect(refused).toMatchObject({ ok: false, code: "TASK_ACTIVE", details: { taskId: t2.id } });
    expect((await a.get(t1.id)).revision).toBe(t1.revision); // untouched
    expect((await a.get(t1.id)).state).toBe("failed");
    expect((await repo.listAgentTasks(A.orgId, A.userId)).filter((t) => isActiveTask(t, clock)).map((t) => t.id)).toEqual([t2.id]);
    // Once t2 is finished, the retry is allowed.
    await a.cancel(t2.id);
    expect((await a.retry(t1.id, { revision: t1.revision })).state).toBe("awaiting_plan_confirmation");
  });

  it("the storage refuses to re-activate a task while the owner has another active one", async () => {
    const { a, repo, docs } = setup();
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t1 = await a.start({ text: ASK });
    await a.cancel(t1.id);
    const t2 = await a.start({ text: ASK });
    const old = (await repo.getAgentTask(t1.id))!;
    const revived = { ...old, state: "awaiting_plan_confirmation" as const, revision: old.revision + 1 };
    expect(await repo.saveAgentTask(revived, old.revision, [], clock)).toEqual({ ok: false, reason: "active", activeTaskId: t2.id });
    expect((await repo.getAgentTask(t1.id))!.state).toBe("cancelled");
  });

  it("a long run that keeps saving renews its lease and is never shown as interrupted", async () => {
    let now = new Date("2026-10-22T05:00:00Z");
    const syn = new SyntheticExtractor();
    // Each read takes 90 s of (fake) time: three reads ≈ 4.5 min, longer than the 2-minute lease.
    const slow: Extractor = { provider: "synthetic", model: null, demo: true, extract: async (i) => { now = new Date(now.getTime() + 90_000); return syn.extract(i); } };
    const repo = new JsonFileRepository(path.join(dir, "db.json"));
    const batches = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: slow, interpreter: new RuleBasedInterpreter(), now: () => now });
    const agent = new AgentService({ batches, repo, interpreter: new RuleBasedInterpreter(), now: () => now }).forActor(A);
    const docs = batches.forActor(A);
    for (const n of ["s01-single-store-clean.png", "s02-three-stores.png", "s04-missing-and-unclear.png"]) await docs.upload({ bytes: SLIP(n), originalName: n });
    const t = await agent.start({ text: ASK });
    const seen: boolean[] = [];
    const save = repo.saveAgentTask.bind(repo);
    repo.saveAgentTask = async (task, rev, ev, at) => {
      const r = await save(task, rev, ev, at);
      if (task.state === "executing") seen.push(isActiveTask(task, now));
      return r;
    };
    await agent.confirmPlan(t.id, { revision: t.revision });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every(Boolean)).toBe(true); // active at every checkpoint, even after 4.5 minutes
  });

  it("the worker that closes a requested cancellation keeps the request in the task's activity log", async () => {
    const { extractor, gate: g } = gatedExtractor();
    const { a, docs } = setup(extractor);
    await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    const working = a.confirmPlan(t.id, { revision: t.revision });
    await g.reached;
    await a.cancel(t.id);
    g.open();
    const final = await working;
    expect(final.log.some((l) => l.label.startsWith(`Cancellation requested by ${A.userId}`))).toBe(true);
  });
});

describe("P2 timing points listed in the verification brief", () => {
  it("cancel before reading begins (plan shown, not confirmed): nothing changed, documents untouched", async () => {
    const { a, docs } = setup();
    const d = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    const t = await a.start({ text: ASK });
    const c = await a.cancel(t.id);
    expect(c.outcome?.summary).toBe("Cancelled. This task did not change anything. Not done: s01.png: not read.");
    expect((await docs.view(d.id)).batch.status).toBe("uploaded");
  });

  it("cancel after reading completes (waiting for approval): the reads are reported, no drafts exist", async () => {
    const { a, docs } = setup();
    const d1 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
    await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
    let t = await a.start({ text: ASK });
    t = await a.confirmPlan(t.id, { revision: t.revision });
    expect(t.state).toBe("awaiting_approval");
    const c = await a.cancel(t.id);
    expect(c.outcome?.summary).toBe(
      "Cancelled. Completed before stopping: s01.png: read (now in review); s02.png: read (now in review). Not done: s01.png: ready but not approved; s02.png: ready but not approved.",
    );
    expect((await docs.view(d1.id)).batch.status).toBe("in_review");
    expect((await docs.view(d1.id)).orders).toHaveLength(0);
  });
});
