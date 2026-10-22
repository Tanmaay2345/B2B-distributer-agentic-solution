import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * HTTP route tests for the agent API (Phase 2): the real route handlers, the real container
 * (background mode, offline synthetic reader), dev identity headers. A temporary data folder;
 * no network. Covers ownership, organisation isolation, task conflicts and approval permissions.
 */

const SLIP = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), "eval/synthetic/images", name)));
const ASK = "Process today's distributor slips and prepare draft orders for each retailer.";
const ME = { "x-dev-user-id": "anita", "x-dev-org-id": "org-a" };
const SAME_ORG_OTHER_USER = { "x-dev-user-id": "arjun", "x-dev-org-id": "org-a" };
const OTHER_ORG = { "x-dev-user-id": "bharat", "x-dev-org-id": "org-b" };

let dir: string;
const saved = { DATA_DIR: process.env.DATA_DIR, EXTRACTION_PROVIDER: process.env.EXTRACTION_PROVIDER };
type G = { batchService?: unknown; agentService?: unknown; repo?: unknown };

beforeAll(() => {
  process.env.EXTRACTION_PROVIDER = "synthetic";
});
afterAll(() => {
  process.env.DATA_DIR = saved.DATA_DIR;
  process.env.EXTRACTION_PROVIDER = saved.EXTRACTION_PROVIDER;
});
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-routes-"));
  process.env.DATA_DIR = path.relative(process.cwd(), dir); // the container joins DATA_DIR to cwd
  const g = globalThis as unknown as G;
  g.batchService = g.agentService = g.repo = undefined; // fresh container per test
});
afterEach(async () => {
  const { getAgentService } = await import("@/server/container");
  await getAgentService().idle();
  await rm(dir, { recursive: true, force: true });
});

async function routes() {
  return {
    tasks: await import("@/app/api/agent/tasks/route"),
    task: await import("@/app/api/agent/tasks/[taskId]/route"),
    plan: await import("@/app/api/agent/tasks/[taskId]/plan/route"),
    answer: await import("@/app/api/agent/tasks/[taskId]/answer/route"),
    change: await import("@/app/api/agent/tasks/[taskId]/change/route"),
    approve: await import("@/app/api/agent/tasks/[taskId]/approve/route"),
    cancel: await import("@/app/api/agent/tasks/[taskId]/cancel/route"),
    retry: await import("@/app/api/agent/tasks/[taskId]/retry/route"),
    correct: await import("@/app/api/agent/tasks/[taskId]/correct/route"),
    document: await import("@/app/api/agent/tasks/[taskId]/documents/[batchId]/route"),
    container: await import("@/server/container"),
  };
}

const req = (headers: Record<string, string>, body?: unknown) =>
  new Request("http://localhost/api", { method: body === undefined ? "GET" : "POST", headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
async function json(res: Response) {
  return { status: res.status, body: (await res.json()) as { ok: boolean; data?: Record<string, unknown> & { id?: string; revision?: number; state?: string }; error?: { code: string } } };
}

async function startWithDocs() {
  const r = await routes();
  const docs = r.container.getService().forActor({ userId: "anita", orgId: "org-a" });
  const d1 = await docs.upload({ bytes: SLIP("s01-single-store-clean.png"), originalName: "s01.png" });
  const d2 = await docs.upload({ bytes: SLIP("s02-three-stores.png"), originalName: "s02.png" });
  const started = await json(await r.tasks.POST(req(ME, { text: ASK, requestId: "route-start-001" })));
  return { r, docs, d1, d2, started };
}

describe("agent routes over HTTP", () => {
  it("start → plan with selection → background reading → approval, all through the routes", async () => {
    const { r, docs, d1, d2, started } = await startWithDocs();
    expect(started.status).toBe(200);
    const id = started.body.data!.id!;
    const planned = await json(await r.plan.POST(req(ME, { revision: started.body.data!.revision, batchIds: [d2.id] }), params({ taskId: id })));
    expect(planned.status).toBe(200);
    expect(planned.body.data!.state).toBe("executing"); // reading continues in the background
    await r.container.getAgentService().idle();
    const now = await json(await r.task.GET(req(ME), params({ taskId: id })));
    expect(now.body.data!.state).toBe("awaiting_approval");
    const pending = now.body.data!.pending as { documents: { batchId: string; revision: number }[] };
    expect(pending.documents.map((x) => x.batchId)).toEqual([d2.id]);
    const approved = await json(await r.approve.POST(req(ME, { revision: now.body.data!.revision, documents: pending.documents.map((x) => ({ batchId: x.batchId, revision: x.revision })) }), params({ taskId: id })));
    expect(approved.status).toBe(200);
    expect(approved.body.data!.state).toBe("completed");
    expect((await docs.view(d2.id)).orders).toHaveLength(3);
    expect((await docs.view(d1.id)).batch.status).toBe("uploaded"); // not selected, not read
  });

  it("another user (same organisation) and another organisation get 404 on every task route", async () => {
    const { r, d1, started } = await startWithDocs();
    const id = started.body.data!.id!;
    const rev = started.body.data!.revision!;
    for (const who of [SAME_ORG_OTHER_USER, OTHER_ORG]) {
      const calls: [string, Promise<Response>][] = [
        ["get", r.task.GET(req(who), params({ taskId: id }))],
        ["plan", r.plan.POST(req(who, { revision: rev }), params({ taskId: id }))],
        ["answer", r.answer.POST(req(who, { revision: rev, questionId: "q", answer: "5" }), params({ taskId: id }))],
        ["change", r.change.POST(req(who, { revision: rev, decision: "confirm" }), params({ taskId: id }))],
        ["approve", r.approve.POST(req(who, { revision: rev, documents: [] }), params({ taskId: id }))],
        ["cancel", r.cancel.POST(req(who, {}), params({ taskId: id }))],
        ["retry", r.retry.POST(req(who, { revision: rev }), params({ taskId: id }))],
        ["correct", r.correct.POST(req(who, { revision: rev, batchId: d1.id, text: "Set Colgate quantity to 5" }), params({ taskId: id }))],
        ["document", r.document.POST(req(who, { revision: rev, action: "read" }), params({ taskId: id, batchId: d1.id }))],
      ];
      for (const [name, p] of calls) expect([name, (await p).status]).toEqual([name, 404]);
      const listed = await json(await r.tasks.GET(req(who)));
      expect((listed.body.data!.tasks as unknown[]).length).toBe(0);
    }
    // The owner still sees the task unchanged.
    const mine = await json(await r.task.GET(req(ME), params({ taskId: id })));
    expect(mine.body.data!.revision).toBe(rev);
  });

  it("a second active task is a 409 conflict; a repeated start returns the same task", async () => {
    const { r, started } = await startWithDocs();
    const again = await json(await r.tasks.POST(req(ME, { text: ASK, requestId: "route-start-001" })));
    expect(again.body.data!.id).toBe(started.body.data!.id);
    const second = await json(await r.tasks.POST(req(ME, { text: ASK })));
    expect(second.status).toBe(409);
    expect(second.body.error!.code).toBe("TASK_ACTIVE");
    // Another organisation is not blocked by it.
    const theirs = await json(await r.tasks.POST(req(OTHER_ORG, { text: ASK })));
    expect(theirs.status).toBe(200);
  });

  it("refuses bad bodies, invented documents and stale revisions without changing the task", async () => {
    const { r, started } = await startWithDocs();
    const id = started.body.data!.id!;
    const rev = started.body.data!.revision!;
    expect((await r.plan.POST(req(ME, { revision: rev, skipChecks: true }), params({ taskId: id }))).status).toBe(400);
    expect((await r.plan.POST(req(ME, { revision: rev, batchIds: "all" }), params({ taskId: id }))).status).toBe(400);
    const forged = await json(await r.plan.POST(req(ME, { revision: rev, batchIds: ["invented-document-id"] }), params({ taskId: id })));
    expect([forged.status, forged.body.error!.code]).toEqual([422, "VALIDATION_FAILED"]);
    const stale = await json(await r.plan.POST(req(ME, { revision: rev - 1 }), params({ taskId: id })));
    expect([stale.status, stale.body.error!.code]).toEqual([409, "STALE_REVISION"]);
    const unknown = await json(await r.task.GET(req(ME), params({ taskId: "no-such-task" })));
    expect(unknown.status).toBe(404);
    const after = await json(await r.task.GET(req(ME), params({ taskId: id })));
    expect([after.body.data!.state, after.body.data!.revision]).toEqual(["awaiting_plan_confirmation", rev]);
  });

  it("approval is the owner's only, needs the revision shown, and cannot be repeated", async () => {
    const { r, docs, d2, started } = await startWithDocs();
    const id = started.body.data!.id!;
    await r.plan.POST(req(ME, { revision: started.body.data!.revision, batchIds: [d2.id] }), params({ taskId: id }));
    await r.container.getAgentService().idle();
    const now = await json(await r.task.GET(req(ME), params({ taskId: id })));
    const docsOffered = (now.body.data!.pending as { documents: { batchId: string; revision: number }[] }).documents.map((x) => ({ batchId: x.batchId, revision: x.revision }));
    expect((await r.approve.POST(req(SAME_ORG_OTHER_USER, { revision: now.body.data!.revision, documents: docsOffered }), params({ taskId: id }))).status).toBe(404);
    const wrongRev = await json(await r.approve.POST(req(ME, { revision: now.body.data!.revision, documents: [{ batchId: d2.id, revision: docsOffered[0].revision - 1 }] }), params({ taskId: id })));
    expect([wrongRev.status, wrongRev.body.error!.code]).toEqual([409, "STALE_REVISION"]);
    const body = { revision: now.body.data!.revision, requestId: "route-approve-001", documents: docsOffered };
    expect((await r.approve.POST(req(ME, body), params({ taskId: id }))).status).toBe(200);
    expect((await r.approve.POST(req(ME, body), params({ taskId: id }))).status).toBe(200); // replay: same result
    expect((await docs.view(d2.id)).orders).toHaveLength(3); // not 6
  });
});
