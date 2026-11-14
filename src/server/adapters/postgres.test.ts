import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { AgentTask } from "@/domain/agent";
import type { AuditEvent, Batch } from "@/domain/types";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService } from "../service";
import { MockSpeechToText, RuleBasedInterpreter } from "../voice/offline";
import { LocalDocumentStorage } from "./local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./pg-test-db";
import { PostgresRepository } from "./postgres";

/**
 * Supabase PostgreSQL persistence (D-042): the real migration on a real PostgreSQL,
 * with the Supabase auth/storage shim. Skipped when no PostgreSQL is available
 * (set TEST_DATABASE_URL or install the server binaries).
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "6"), row("Maggi 70g", "10", "box")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Tata Salt 1kg", "20")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

const available = Boolean(pgAdminUrl());
const suite = describe.skipIf(!available);

let db: TestDatabase;
let files: string;
let clock: Date;
let A: { orgId: string; userId: string };
let B: { orgId: string; userId: string };

function service(repo: PostgresRepository = db.repo) {
  return new BatchService({
    storage: new LocalDocumentStorage(files),
    repo,
    extractor: new FixtureExtractor(SLIP),
    speech: new MockSpeechToText({}),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
}

async function reviewed(s: ReturnType<BatchService["forActor"]>, n = 1) {
  const up = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  return s.runExtraction(up.id);
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

const rowId = (b: Batch, name: string) => b.review!.rows.find((r) => r.productName.value === name)!.id;
const tick = () => (clock = new Date(clock.getTime() + 1000));

suite("PostgreSQL persistence (Supabase schema)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db?.drop();
  });
  beforeEach(async () => {
    files = await mkdtemp(path.join(tmpdir(), "pg-docs-"));
    clock = new Date("2026-10-22T09:00:00.000Z");
    A = await db.addAccount("Distributor A");
    B = await db.addAccount("Distributor B");
  });
  afterEach(async () => {
    await rm(files, { recursive: true, force: true });
  });

  it("stores the whole workflow and reads it back exactly: upload → extraction → correction → proposal → approval → orders → audit", async () => {
    const a = service().forActor(A);
    const batch = await reviewed(a);
    tick();
    const edited = await a.edit(batch.id, { op: "set_row_field", rowId: rowId(batch, "Maggi 70g"), field: "quantity", status: "present", value: "12" }, batch.revision, "edit-12345678");
    tick();
    const outcome = await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-12345678" });
    if (outcome.status !== "proposal_created") throw new Error(`expected a proposal, got ${outcome.status}`);
    tick();
    await a.confirmProposal(batch.id, outcome.proposal.id, { confirmedValue: "21" }); // exact number (D-033)
    tick();
    const current = await a.view(batch.id);
    const approved = await a.confirm(batch.id, current.batch.revision);

    expect(approved.batch.status).toBe("populated");
    expect(approved.orders).toHaveLength(2);
    expect(approved.orders.find((o) => o.header.partyName === "Gupta Kirana")!.lines[0].qnty).toBe(21);

    // A fresh repository (= server restart) returns identical records.
    const restarted = PostgresRepository.connect(db.url);
    try {
      const s2 = service(restarted).forActor(A);
      const again = await s2.view(batch.id);
      expect(again.batch).toEqual(approved.batch);
      expect(again.orders).toEqual(approved.orders);
      expect(await restarted.getProposal(outcome.proposal.id)).toEqual(await db.repo.getProposal(outcome.proposal.id));
      const events = await s2.audit(batch.id);
      expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["document_uploaded", "extraction_completed", "set_row_field", "proposal_created", "approved", "draft_order_created"]));
      // The confirmed proposal's change is audited as a correction linked to it.
      expect(events.some((e) => e.action === "set_row_field" && e.proposalId === outcome.proposal.id)).toBe(true);
      expect(events.map((e) => e.at)).toEqual([...events.map((e) => e.at)].sort()); // insertion order
      expect((await s2.order(approved.orders[0].id)).order).toEqual(approved.orders[0]);
      expect(await restarted.getExtraction(batch.id)).toMatchObject({ batchId: batch.id, provider: "fixture" });
    } finally {
      await restarted.close();
    }
    expect(edited.revision).toBe(batch.revision + 1);

    // Corrections are queryable relationally.
    const corrections = await db.sql`select seq, action, change->>'field' as field from batch_edits where batch_id = ${batch.id} and kind = 'correction' order by seq`;
    expect(corrections.map((c) => c.field)).toEqual(["quantity", "quantity"]);
  });

  it("does not duplicate a correction, a proposal or an approval when the request is retried", async () => {
    const a = service().forActor(A);
    const batch = await reviewed(a);
    const op = { op: "set_row_field" as const, rowId: rowId(batch, "Maggi 70g"), field: "quantity" as const, status: "present" as const, value: "14" };
    await a.edit(batch.id, op, batch.revision, "edit-aaaaaaaa");
    const replay = await a.submitEdit(batch.id, op, batch.revision, "edit-aaaaaaaa");
    expect(replay).toMatchObject({ status: "applied", replayed: true });
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision + 1);

    const cmd = { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-aaaaaaaa" };
    const [p1, p2] = await Promise.all([a.interpretCommand(batch.id, cmd), a.interpretCommand(batch.id, cmd)]); // racing retries
    expect(p1.status === "proposal_created" && p2.status === "proposal_created" && p1.proposal.id === p2.proposal.id).toBe(true);
    const proposals = await db.sql`select count(*)::int as n from proposals where batch_id = ${batch.id}`;
    expect(proposals[0].n).toBe(1);

    if (p1.status !== "proposal_created") throw new Error("unreachable");
    const exact = { confirmedValue: "21" }; // D-033
    const decisions = await Promise.all([a.confirmProposal(batch.id, p1.proposal.id, exact), a.confirmProposal(batch.id, p1.proposal.id, exact), a.confirmProposal(batch.id, p1.proposal.id, exact)]);
    expect(decisions.filter((d) => !d.alreadyDecided)).toHaveLength(1);

    const rev = (await a.view(batch.id)).batch.revision;
    const approvals = await Promise.allSettled([a.confirm(batch.id, rev), a.confirm(batch.id, rev), a.confirm(batch.id, rev)]);
    expect(approvals.every((r) => r.status === "fulfilled")).toBe(true);
    const counts = await db.sql`
      select (select count(*)::int from approvals where batch_id = ${batch.id}) as approvals,
             (select count(*)::int from draft_orders where batch_id = ${batch.id}) as orders,
             (select count(*)::int from audit_events where batch_id = ${batch.id} and action = 'approved') as approved_events`;
    expect(counts[0]).toEqual({ approvals: 1, orders: 2, approved_events: 1 });
  });

  it("refuses a second active copy of the same file in one organisation, but not in another", async () => {
    const a = service().forActor(A);
    const b = service().forActor(B);
    await a.upload({ bytes: PNG(7), originalName: "slip.png" });
    expect(await code(a.upload({ bytes: PNG(7), originalName: "again.png" }))).toBe("DUPLICATE_DOCUMENT");
    expect(await code(b.upload({ bytes: PNG(7), originalName: "slip.png" }))).toBe("OK");
  });

  it("writes nothing when any part of a change fails (transaction), and refuses a stale version", async () => {
    const a = service().forActor(A);
    const batch = await reviewed(a);
    const stored = (await db.repo.getBatch(batch.id))!;
    const next = { ...stored, revision: stored.revision + 1, updatedAt: "2026-10-22T10:00:00.000Z" };
    const [existing] = await db.repo.listAuditEvents({ batchId: batch.id });
    // The second event reuses an existing id (unique conflict) → not saved, and the first event and the batch change roll back too.
    expect(await db.repo.saveBatch(next, stored, { events: [{ ...existing, id: randomUUID() }, existing] })).toBe(false);
    // An invalid value (check constraint) → the write fails loudly, again with nothing stored.
    await expect(db.repo.saveBatch(next, stored, { events: [{ ...existing, id: randomUUID(), actor: { userId: "x", via: "telepathy" as never } }] })).rejects.toThrow();
    expect((await db.repo.getBatch(batch.id))!.revision).toBe(stored.revision);
    expect(await db.repo.listAuditEvents({ batchId: batch.id })).toHaveLength(3); // upload + extraction + what was understood

    expect(await db.repo.saveBatch(next, { ...stored, revision: stored.revision - 1 })).toBe(false);
    expect(await db.repo.saveBatch(next, stored)).toBe(true);
    expect(await db.repo.saveBatch({ ...next, revision: next.revision + 1 }, stored)).toBe(false); // someone else already moved it
  });

  it("refuses to shrink a document's edit log (append-only corrections)", async () => {
    const a = service().forActor(A);
    const batch = await reviewed(a);
    const stored = (await db.repo.getBatch(batch.id))!;
    await expect(db.repo.saveBatch({ ...stored, edits: [], updatedAt: "2026-10-22T11:00:00.000Z" }, stored)).rejects.toThrow(/append-only/);
  });

  it("keeps the audit trail append-only even for the database owner", async () => {
    const a = service().forActor(A);
    const batch = await reviewed(a);
    await expect(db.sql`update audit_events set summary = 'x' where batch_id = ${batch.id}`).rejects.toThrow(/append-only/);
    await expect(db.sql`delete from audit_events where batch_id = ${batch.id}`).rejects.toThrow(/append-only/);
  });

  it("hides one distributor's documents, proposals and orders from another through the service", async () => {
    const a = service().forActor(A);
    const b = service().forActor(B);
    const batch = await reviewed(a);
    const p = await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21" });
    const done = await a.confirm(batch.id, (await a.view(batch.id)).batch.revision).catch(() => null);
    expect(await b.list()).toEqual([]);
    for (const attempt of [() => b.view(batch.id), () => b.audit(batch.id), () => b.document(batch.id), () => b.openProposals(batch.id)]) {
      expect(await code(attempt())).toBe("NOT_FOUND");
    }
    if (p.status === "proposal_created") expect(await code(b.confirmProposal(batch.id, p.proposal.id))).toBe("NOT_FOUND");
    if (done?.orders[0]) expect(await code(b.order(done.orders[0].id))).toBe("NOT_FOUND");
    expect(await code(b.view("not-a-uuid"))).toBe("NOT_FOUND");
  });

  it("resolves a signed-in user's distributor account from their membership", async () => {
    expect(await db.repo.orgForUser(A.userId)).toBe(A.orgId);
    expect(await db.repo.orgForUser(randomUUID())).toBeNull();
    // One account per user (D-042).
    await expect(db.sql`insert into memberships (org_id, user_id) values (${B.orgId}, ${A.userId})`).rejects.toThrow();
  });

  it("purges assistant records past retention without touching the audit trail", async () => {
    const a = service().forActor(A);
    const batch = await reviewed(a);
    await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21" });
    const events = (await a.audit(batch.id)).length;
    expect((await db.repo.purge("2100-01-01T00:00:00.000Z")).proposals).toBeGreaterThanOrEqual(1);
    expect((await db.sql`select count(*)::int as n from proposals`)[0].n).toBe(0);
    expect(await a.audit(batch.id)).toHaveLength(events);
  });
});

/** Row Level Security as a browser (publishable key + a user's session) would see it. */
suite("Row Level Security (defence in depth for direct browser access)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    files = await mkdtemp(path.join(tmpdir(), "pg-docs-"));
    clock = new Date("2026-10-22T09:00:00.000Z");
  });
  afterAll(async () => {
    await db?.drop();
    await rm(files, { recursive: true, force: true });
  });

  /** Runs `fn` inside a transaction as the given API role and user, like PostgREST does. */
  async function as<T>(role: "anon" | "authenticated", userId: string | null, fn: (tx: TestDatabase["sql"]) => Promise<T>): Promise<T> {
    return (await db.sql.begin(async (tx) => {
      await tx.unsafe(`set local role ${role}`);
      if (userId) await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role })}, true)`;
      return fn(tx as unknown as TestDatabase["sql"]);
    })) as T;
  }

  it("lets members read only their own organisation's rows, and nobody write", async () => {
    A = await db.addAccount("Distributor A");
    B = await db.addAccount("Distributor B");
    const colleague = await db.addUser(A.orgId);
    const a = service().forActor(A);
    const batch = await reviewed(a);
    const p = await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21" });
    await a.confirm(batch.id, (await a.view(batch.id)).batch.revision).catch(() => undefined);
    await db.sql`insert into storage.objects (bucket_id, name) values ('documents', ${batch.document.storageKey})`;

    const count = (tx: TestDatabase["sql"], table: string) => tx.unsafe(`select count(*)::int as n from ${table}`).then((r) => Number(r[0].n));
    const tables = ["batches", "batch_edits", "extractions", "audit_events", "organizations", "memberships"];

    for (const t of tables) expect(await as("authenticated", A.userId, (tx) => count(tx, t)), `A reads ${t}`).toBeGreaterThan(0);
    for (const t of ["batches", "batch_edits", "extractions", "audit_events", "proposals", "draft_orders", "draft_order_lines", "approvals"]) {
      expect(await as("authenticated", B.userId, (tx) => count(tx, t)), `B reads ${t}`).toBe(0);
    }
    // B sees only its own organisation and membership.
    expect(await as("authenticated", B.userId, (tx) => tx`select id from organizations`.then((r) => r.map((x) => String(x.id))))).toEqual([B.orgId]);
    expect(await as("authenticated", B.userId, (tx) => tx`select org_id from memberships`.then((r) => r.map((x) => String(x.org_id))))).toEqual([B.orgId]);
    expect(await as("authenticated", A.userId, (tx) => count(tx, "proposals"))).toBe(p.status === "proposal_created" ? 1 : 0);
    // A colleague in the same organisation sees the document but not someone else's proposals.
    expect(await as("authenticated", colleague, (tx) => count(tx, "batches"))).toBe(1);
    expect(await as("authenticated", colleague, (tx) => count(tx, "proposals"))).toBe(0);
    // Signed out: nothing at all.
    await expect(as("anon", null, (tx) => count(tx, "batches"))).rejects.toThrow(/permission denied/);

    // Storage: only members of the owning organisation can read the file's object row.
    expect(await as("authenticated", A.userId, (tx) => count(tx, "storage.objects"))).toBe(1);
    expect(await as("authenticated", B.userId, (tx) => count(tx, "storage.objects"))).toBe(0);
    await expect(as("authenticated", A.userId, (tx) => tx`insert into storage.objects (bucket_id, name) values ('documents', 'x.png')`)).rejects.toThrow(/row-level security/);

    // No writes from browser roles, even to their own organisation.
    await expect(as("authenticated", A.userId, (tx) => tx`update batches set status = 'cancelled' where id = ${batch.id}`)).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", A.userId, (tx) => tx`insert into memberships (org_id, user_id) values (${B.orgId}, ${A.userId})`)).rejects.toThrow(/permission denied/);
    expect((await db.repo.getBatch(batch.id))!.status).not.toBe("cancelled");
  });

  it("keeps the exact-number check of a typed quantity change across a restart (proposals.value_check, D-033)", async () => {
    // This group shares one database across tests: fresh accounts, as in the first test above.
    A = await db.addAccount("Distributor A");
    B = await db.addAccount("Distributor B");
    const a = service().forActor(A);
    const batch = await reviewed(a);
    const p = await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21" });
    if (p.status !== "proposal_created") throw new Error("expected a proposal");
    expect(p.proposal.valueCheck).toMatchObject({ field: "quantity", value: "21", before: "20" });
    const restarted = PostgresRepository.connect(db.url);
    try {
      expect((await restarted.getProposal(p.proposal.id))!.valueCheck).toEqual(p.proposal.valueCheck);
      const s2 = service(restarted).forActor(A);
      expect(await code(s2.confirmProposal(batch.id, p.proposal.id))).toBe("CONFIRMATION_REQUIRED");
      expect((await s2.confirmProposal(batch.id, p.proposal.id, { confirmedValue: "21" })).status).toBe("applied");
    } finally {
      await restarted.close();
    }
  });

  it("stores agent tasks: one active task per user across connections, revision-checked saves, agent audit rows (merge v2.2)", async () => {
    // This group shares one database across tests: fresh accounts, as in the first test above.
    A = await db.addAccount("Distributor A");
    B = await db.addAccount("Distributor B");
    const now = new Date(clock);
    const task = (owner: { orgId: string; userId: string }, state: AgentTask["state"] = "awaiting_plan_confirmation"): AgentTask => ({
      id: randomUUID(), orgId: owner.orgId, createdBy: owner.userId, createdAt: now.toISOString(), updatedAt: now.toISOString(), revision: 0,
      kind: "process_documents", state, input: { text: "Process today's slips", transcriptionId: null, via: "text_command" },
      scope: { day: "2026-10-22", timezone: "Asia/Kolkata", includeEarlier: false }, documents: [], pending: null,
      knownIds: { batches: [], rows: [], groups: [], proposals: [] }, skipped: [], handledRequests: [], lease: null, log: [], outcome: null,
    });
    const event = (t: AgentTask, batchId: string = t.id): AuditEvent => ({
      id: randomUUID(), orgId: t.orgId, at: now.toISOString(), actor: { userId: t.createdBy, via: "text_command" }, action: "agent_task_started",
      entity: { type: "agent_task", id: t.id }, batchId, target: null, before: null, after: null, summary: "Task started", revision: null, requestId: null, proposalId: null,
    });

    // Two server processes (two connections) start a task for the same user at once: exactly one is stored.
    const other = PostgresRepository.connect(db.url);
    const [t1, t2] = [task(A), task(A)];
    let winner: AgentTask;
    try {
      const results = await Promise.all([db.repo.insertAgentTask(t1, [event(t1)], "start-0001", now), other.insertAgentTask(t2, [event(t2)], "start-0002", now)]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      winner = results[0].ok ? t1 : t2;
      const loser = results[0].ok ? results[1] : results[0];
      expect(loser).toEqual({ ok: false, reason: "active", activeTaskId: winner.id });
    } finally {
      await other.close();
    }
    expect((await db.sql`select count(*)::int as n from audit_events where entity_type = 'agent_task'`)[0].n).toBe(1); // the refused insert wrote nothing
    // A retried start with the same key returns the stored task; another distributor is not blocked.
    expect(await db.repo.insertAgentTask(task(A), [], winner.id === t1.id ? "start-0001" : "start-0002", now)).toEqual({ ok: false, reason: "duplicate_request", taskId: winner.id });
    expect((await db.repo.insertAgentTask(task(B), [], "start-0003", now)).ok).toBe(true);
    expect(await db.repo.getAgentTask(winner.id)).toEqual(winner);
    expect((await db.repo.listAgentTasks(A.orgId, A.userId)).map((t) => t.id)).toEqual([winner.id]);

    // Saves are revision-checked; a document-level event keeps its document, a task-level one has none.
    const batch = await reviewed(service().forActor(A));
    const next = { ...winner, revision: 1, state: "completed" as const };
    expect(await db.repo.saveAgentTask(next, 0, [event(winner, batch.id)], now)).toEqual({ ok: true });
    expect(await db.repo.saveAgentTask({ ...next, revision: 2 }, 0, [event(winner)], now)).toEqual({ ok: false, reason: "revision" });
    const rows = await db.sql`select batch_id from audit_events where entity_id = ${winner.id} order by seq`;
    expect(rows.map((r) => (r.batch_id == null ? null : String(r.batch_id)))).toEqual([null, batch.id]);
    const events = await db.repo.listAuditEvents({ entityId: winner.id });
    expect(events.map((e) => e.batchId)).toEqual([winner.id, batch.id]); // the app sees the task id for task-level events
    expect((await db.repo.listAuditEvents({ batchId: winner.id })).map((e) => e.id)).toEqual([events[0].id]);
    // Once finished, the user can start a new task.
    expect((await db.repo.insertAgentTask(task(A), [], "start-0004", now)).ok).toBe(true);

    // Browsers: only the creator reads their tasks; nobody writes.
    expect(await as("authenticated", A.userId, (tx) => tx`select count(*)::int as n from agent_tasks`.then((r) => Number(r[0].n)))).toBe(2);
    expect(await as("authenticated", B.userId, (tx) => tx`select count(*)::int as n from agent_tasks`.then((r) => Number(r[0].n)))).toBe(1);
    await expect(as("authenticated", A.userId, (tx) => tx`update agent_tasks set state = 'cancelled'`)).rejects.toThrow(/permission denied/);
  });

  it("D-144: the scheduler's list of agent tasks following document jobs — this environment's only, executing only, oldest first", async () => {
    const owners = [await db.addAccount("Distributor F1"), await db.addAccount("Distributor F2"), await db.addAccount("Distributor F3"), await db.addAccount("Distributor F4")];
    const at = (s: number) => new Date(clock.getTime() + s * 1000);
    const task = (owner: { orgId: string; userId: string }, state: AgentTask["state"], following: AgentTask["following"]): AgentTask => ({
      id: randomUUID(), orgId: owner.orgId, createdBy: owner.userId, createdAt: at(0).toISOString(), updatedAt: at(0).toISOString(), revision: 0,
      kind: "process_documents", state, input: { text: "Process today's slips", transcriptionId: null, via: "voice" },
      scope: { day: "2026-10-22", timezone: "Asia/Kolkata", includeEarlier: false }, documents: [], pending: null,
      knownIds: { batches: [], rows: [], groups: [], proposals: [] }, skipped: [], handledRequests: [], lease: null, log: [], outcome: null, following,
    });
    const [older, newer, otherScope, waiting] = [
      task(owners[0], "executing", { since: at(0).toISOString(), until: null, scope: "production" }),
      task(owners[1], "executing", { since: at(0).toISOString(), until: null, scope: "production" }),
      task(owners[2], "executing", { since: at(0).toISOString(), until: null, scope: "preview" }),
      task(owners[3], "awaiting_approval", null),
    ];
    expect((await db.repo.insertAgentTask(older, [], null, at(1))).ok).toBe(true);
    expect((await db.repo.insertAgentTask(newer, [], null, at(2))).ok).toBe(true);
    expect((await db.repo.insertAgentTask(otherScope, [], null, at(3))).ok).toBe(true);
    expect((await db.repo.insertAgentTask(waiting, [], null, at(4))).ok).toBe(true);
    const ids = (ts: AgentTask[]) => ts.map((t) => t.id);
    expect(ids(await db.repo.listFollowingAgentTasks("production", 10))).toEqual([older.id, newer.id]);
    expect(ids(await db.repo.listFollowingAgentTasks("production", 1))).toEqual([older.id]);
    expect(ids(await db.repo.listFollowingAgentTasks("preview", 10))).toEqual([otherScope.id]);
    // No longer following (moved on): no longer listed.
    expect((await db.repo.saveAgentTask({ ...older, following: null, state: "awaiting_approval", revision: 1 }, 0, [], at(5))).ok).toBe(true);
    expect(ids(await db.repo.listFollowingAgentTasks("production", 10))).toEqual([newer.id]);
  });

  it("creates the documents bucket as private with the upload limits", async () => {
    const [bucket] = await db.sql`select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'documents'`;
    expect(bucket.public).toBe(false);
    expect(Number(bucket.file_size_limit)).toBe(20 * 1024 * 1024);
    expect(bucket.allowed_mime_types).toEqual(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
  });
});

suite("local synthetic test session lookup (D-053)", () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.drop();
  });

  it("finds a member only of an organisation named SYNTHETIC TEST …", async () => {
    const synthetic = await db.addAccount("SYNTHETIC TEST — Distributor Z");
    const real = await db.addAccount("Sharma Distributors");
    const email = async (userId: string) => String((await db.sql`select email from auth.users where id = ${userId}`)[0].email);
    expect(await db.repo.syntheticMember(await email(synthetic.userId))).toEqual(synthetic);
    expect(await db.repo.syntheticMember(await email(real.userId))).toBeNull();
    expect(await db.repo.syntheticMember("nobody@example.com")).toBeNull();
  });
});
