import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SYNTHETIC_DIR } from "@/eval/synthetic";
import { textAsWav } from "@/lib/wav";
import { LocalDocumentStorage } from "./adapters/local";
import { createTestDatabase, pgAdminUrl, type TestDatabase } from "./adapters/pg-test-db";
import { PostgresRepository } from "./adapters/postgres";
import { SyntheticExtractor } from "./extractors/synthetic";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";

/**
 * Voice command acceptance on PostgreSQL (the real migrations + Supabase auth/storage shim on a
 * throwaway local PostgreSQL; not the live Supabase project). Synthetic slip s02: "Colgate 100g"
 * for "Raju General Store" starts at 24. Every check reads the persisted state back with SQL.
 * The transcript is given (the speech provider is the offline mock): this tests everything after
 * speech recognition, not Gnani.
 */
const available = Boolean(pgAdminUrl());
const suite = describe.skipIf(!available);
const RUN = `vtest-${Date.now()}`; // traceable test-run id, used as the request-id prefix

let db: TestDatabase;
let files: string;
let A: { orgId: string; userId: string };
let B: { orgId: string; userId: string };
let slip: Uint8Array;

type Row = { id: string; groupId: string; productName: { value: string | null }; quantity: { value: unknown } };
type Group = { id: string; retailerName: { value: string | null } };

beforeAll(async () => {
  if (!available) return;
  db = await createTestDatabase();
  files = await mkdtemp(path.join(tmpdir(), "voice-pg-"));
  A = await db.addAccount("Synthetic Test Distributor A");
  B = await db.addAccount("Synthetic Test Distributor B");
  slip = new Uint8Array(await readFile(path.join(SYNTHETIC_DIR, "images", "s02-three-stores.png")));
});
afterAll(async () => {
  if (!available) return;
  await db.drop();
  await rm(files, { recursive: true, force: true });
});

const service = (transcript: string, repo: PostgresRepository = db.repo) =>
  new BatchService({ storage: new LocalDocumentStorage(files), repo, extractor: new SyntheticExtractor(), speech: new MockSpeechToText({ "*": transcript }), interpreter: new RuleBasedInterpreter() });

/** Persisted review rows, read back from PostgreSQL (not from the service's answer). */
async function persisted(batchId: string) {
  const [b] = await db.sql`select status, revision, review from batches where id = ${batchId}`;
  const review = b.review as { groups: Group[]; rows: Row[] };
  const retailer = (r: Row) => review.groups.find((g) => g.id === r.groupId)?.retailerName.value;
  return {
    status: String(b.status),
    revision: Number(b.revision),
    rows: review.rows.map((r) => ({ id: r.id, product: r.productName.value, retailer: retailer(r), quantity: r.quantity.value })),
  };
}
const colgate = (p: Awaited<ReturnType<typeof persisted>>) => p.rows.find((r) => r.product === "Colgate 100g" && r.retailer === "Raju General Store")!;
const auditActions = async (batchId: string) => (await db.sql`select action, via, target from audit_events where batch_id = ${batchId} order by seq`).map((e) => ({ action: String(e.action), via: String(e.via), target: e.target }));
const draftOrders = async () => Number((await db.sql`select count(*)::int as n from draft_orders`)[0].n);

/** Upload + synthetic read of slip s02 for org A; returns a fresh batch in review. */
async function freshBatch(s: BatchService) {
  const a = s.forActor(A);
  // The synthetic reader recognises the exact slip bytes and one active copy is allowed per organisation,
  // so the previous test's copy is cancelled first.
  for (const b of await a.list()) if (b.status !== "cancelled") await a.cancel(b.id);
  const up = await a.upload({ bytes: slip, originalName: "s02-three-stores.png" });
  await a.runExtraction(up.id);
  return up.id;
}

suite("voice command on PostgreSQL: 'Change Colgate quantity to 30 for Raju General Store.'", () => {
  it("proposes first (nothing changes), then confirming 30 changes exactly that row 24 → 30, audited, idempotent, no orders", async () => {
    const s = service("Change Colgate quantity to 30 for Raju General Store.");
    const a = s.forActor(A);
    const id = await freshBatch(s);
    const before = await persisted(id);
    expect(before.status).toBe("in_review");
    expect(colgate(before).quantity).toBe(24);

    const t = await a.transcribe({ audio: textAsWav("voice"), requestId: `${RUN}-t1`, batchId: id });
    const outcome = await a.interpretCommand(id, { transcriptionId: t.id, requestId: `${RUN}-c1` });
    expect(outcome.status).toBe("proposal_created");
    if (outcome.status !== "proposal_created") return;
    expect(outcome.proposal.valueCheck).toMatchObject({ field: "quantity", before: "24", value: "30" });
    expect(outcome.proposal.ops).toEqual([expect.objectContaining({ op: "set_row_field", rowId: colgate(before).id, field: "quantity" })]); // the resolved row id
    expect(await persisted(id)).toEqual(before); // a proposal changes nothing

    const applied = await a.confirmProposal(id, outcome.proposal.id, { confirmedValue: "30" });
    expect(applied).toMatchObject({ status: "applied", alreadyDecided: false });
    const after = await persisted(id);
    expect(colgate(after).quantity).toBe(30);
    // Exactly one row changed; every other row is identical.
    expect(after.rows.filter((r) => r.id !== colgate(before).id)).toEqual(before.rows.filter((r) => r.id !== colgate(before).id));
    expect(after.revision).toBe(before.revision + 1);
    expect(after.status).toBe("in_review"); // not approved
    const audit = await auditActions(id);
    expect(audit.filter((e) => e.action === "set_row_field")).toEqual([expect.objectContaining({ via: "voice" })]);
    expect(audit.map((e) => e.action)).toContain("proposal_created");
    expect(await draftOrders()).toBe(0);
    const [p] = await db.sql`select status from proposals where id = ${outcome.proposal.id}`;
    expect(p.status).toBe("applied");

    // Duplicate confirmation: nothing applied twice.
    const again = await a.confirmProposal(id, outcome.proposal.id, { confirmedValue: "30" });
    expect(again.alreadyDecided).toBe(true);
    expect((await persisted(id)).revision).toBe(after.revision);
    expect((await auditActions(id)).filter((e) => e.action === "set_row_field")).toHaveLength(1);
  });

  it("a misheard 34 cannot be applied by confirming 30; nothing is persisted", async () => {
    const s = service("change colgate quantity to 34 raju general store");
    const a = s.forActor(A);
    const id = await freshBatch(s);
    const before = await persisted(id);
    const t = await a.transcribe({ audio: textAsWav("voice"), requestId: `${RUN}-t2`, batchId: id });
    const outcome = await a.interpretCommand(id, { transcriptionId: t.id, requestId: `${RUN}-c2` });
    if (outcome.status !== "proposal_created") throw new Error(`expected a proposal, got ${outcome.status}`);
    expect(outcome.proposal.valueCheck).toMatchObject({ value: "34", mustRetype: true });
    await expect(a.confirmProposal(id, outcome.proposal.id, { confirmedValue: "30" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(a.confirmProposal(id, outcome.proposal.id)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" }); // a bare confirm too
    expect(await persisted(id)).toEqual(before);
    expect((await auditActions(id)).some((e) => e.action === "set_row_field")).toBe(false);
  });

  it("another organisation can neither see nor change the document", async () => {
    const s = service("Change Colgate quantity to 30 for Raju General Store.");
    const id = await freshBatch(s);
    const before = await persisted(id);
    const b = s.forActor(B);
    await expect(b.view(id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(b.interpretCommand(id, { text: "Change Colgate quantity to 30 for Raju General Store." })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await persisted(id)).toEqual(before);
  });

  it("if the audit write fails, the quantity change is rolled back too (one transaction)", async () => {
    const s = service("Change Colgate quantity to 30 for Raju General Store.");
    const a = s.forActor(A);
    const id = await freshBatch(s);
    const t = await a.transcribe({ audio: textAsWav("voice"), requestId: `${RUN}-t4`, batchId: id });
    const outcome = await a.interpretCommand(id, { transcriptionId: t.id, requestId: `${RUN}-c4` });
    if (outcome.status !== "proposal_created") throw new Error(`expected a proposal, got ${outcome.status}`);
    const before = await persisted(id);
    // Make every new audit row fail, as a broken audit store would.
    await db.sql.unsafe(`create or replace function test_refuse_audit() returns trigger language plpgsql as $$ begin raise exception 'audit store unavailable (test)'; end $$`);
    await db.sql.unsafe(`create trigger test_refuse_audit before insert on audit_events for each row execute function test_refuse_audit()`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(a.confirmProposal(id, outcome.proposal.id, { confirmedValue: "30" })).rejects.toThrow();
    } finally {
      await db.sql.unsafe(`drop trigger test_refuse_audit on audit_events`);
      vi.restoreAllMocks();
    }
    expect(await persisted(id)).toEqual(before); // still 24, same revision
    const [p] = await db.sql`select status from proposals where id = ${outcome.proposal.id}`;
    expect(p.status).toBe("pending"); // not marked applied either
  });

  it("an unreachable database fails the command; it is never reported as applied", async () => {
    const down = PostgresRepository.connect("postgres://nobody@127.0.0.1:1/none");
    const s = service("Change Colgate quantity to 30 for Raju General Store.", down);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = await s.forActor(A).interpretCommand("00000000-0000-4000-8000-000000000000", { text: "Change Colgate quantity to 30 for Raju General Store." }).catch((e) => e);
    vi.restoreAllMocks();
    expect(error).toBeInstanceOf(Error);
    expect(String(error.message)).not.toMatch(/password/i);
  });
});

/** Persisted delivery instructions per retailer, read back with SQL. */
async function deliveries(batchId: string) {
  const [b] = await db.sql`select review from batches where id = ${batchId}`;
  const review = b.review as { groups: { retailerName: { value: string | null }; deliveryOrInstructions: { value: string | null } }[] };
  return Object.fromEntries(review.groups.map((g) => [g.retailerName.value, g.deliveryOrInstructions.value]));
}
const say = async (s: BatchService, id: string, tag: string) => {
  const a = s.forActor(A);
  const t = await a.transcribe({ audio: textAsWav("voice"), requestId: `${RUN}-${tag}-t`, batchId: id });
  return a.interpretCommand(id, { transcriptionId: t.id, requestId: `${RUN}-${tag}-c` });
};

suite("voice workflow on PostgreSQL: rejection, cancellation, duplicates, other retailers, delivery (D-052)", () => {
  it("a rejected proposal leaves every persisted row unchanged and cannot be confirmed later", async () => {
    const s = service("Change Colgate quantity to 30 for Raju General Store.");
    const id = await freshBatch(s);
    const before = await persisted(id);
    const o = await say(s, id, "rej");
    if (o.status !== "proposal_created") throw new Error(o.status);
    expect(o.proposal.valueCheck).toMatchObject({ value: "30", mustRetype: true }); // spoken: never pre-filled
    await s.forActor(A).rejectProposal(id, o.proposal.id);
    await expect(s.forActor(A).confirmProposal(id, o.proposal.id, { confirmedValue: "30" })).rejects.toMatchObject({ code: "PROPOSAL_CLOSED" });
    expect(await persisted(id)).toEqual(before);
    expect(String((await db.sql`select status from proposals where id = ${o.proposal.id}`)[0].status)).toBe("rejected");
    expect((await auditActions(id)).map((e) => e.action)).toEqual(expect.arrayContaining(["proposal_created", "proposal_rejected"]));
    expect((await auditActions(id)).some((e) => e.action === "set_row_field")).toBe(false);
  });

  it("a misheard name is offered as a stored question; cancelling it changes nothing", async () => {
    const s = service("raju general store ke liye kalgat quantity 30 kar do");
    const id = await freshBatch(s);
    const before = await persisted(id);
    const o = await say(s, id, "cxl");
    if (o.status !== "clarification_required" || !o.clarificationId) throw new Error(JSON.stringify(o));
    expect(o.candidates.map((c) => c.label)).toEqual(["Colgate 100g"]);
    await s.forActor(A).cancelClarification(id, o.clarificationId);
    await expect(s.forActor(A).resolveClarification(id, o.clarificationId, o.candidates[0].id)).rejects.toMatchObject({ code: "CLARIFICATION_CLOSED" });
    expect(String((await db.sql`select status from clarifications where id = ${o.clarificationId}`)[0].status)).toBe("cancelled");
    expect(await persisted(id)).toEqual(before);
    expect(Number((await db.sql`select count(*)::int as n from proposals where batch_id = ${id}`)[0].n)).toBe(0);
  });

  it("a command naming another retailer does not change Raju's line, and no question is stored", async () => {
    const s = service("Change Colgate quantity to 30 for Annapurna Stores.");
    const id = await freshBatch(s);
    const before = await persisted(id);
    const o = await say(s, id, "other");
    expect(o).toMatchObject({ status: "clarification_required", clarificationId: null });
    expect(await persisted(id)).toEqual(before);
    expect(Number((await db.sql`select count(*)::int as n from clarifications where batch_id = ${id}`)[0].n)).toBe(0);
  });

  it("a spoken delivery instruction is persisted for that retailer only after confirmation, audited as voice", async () => {
    const s = service("Raju General Store ke liye kal delivery rakhna");
    const id = await freshBatch(s);
    const before = await deliveries(id);
    const o = await say(s, id, "dlv");
    if (o.status !== "proposal_created") throw new Error(o.status);
    expect(await deliveries(id)).toEqual(before);
    await s.forActor(A).confirmProposal(id, o.proposal.id);
    expect(await deliveries(id)).toEqual({ ...before, "Raju General Store": "kal delivery rakhna" });
    expect((await auditActions(id)).filter((e) => e.action === "set_group_field")).toEqual([expect.objectContaining({ via: "voice" })]);
  });

  // Last: an approved (populated) copy of s02 cannot be cancelled, so no fresh copy can follow it.
  it("a repeated command request gives the same proposal; a repeated approval creates the orders once", async () => {
    const s = service("Change Colgate quantity to 30 for Raju General Store.");
    const a = s.forActor(A);
    const id = await freshBatch(s);
    const t = await a.transcribe({ audio: textAsWav("voice"), requestId: `${RUN}-dup-t`, batchId: id });
    const first = await a.interpretCommand(id, { transcriptionId: t.id, requestId: `${RUN}-dup-c` });
    const second = await a.interpretCommand(id, { transcriptionId: t.id, requestId: `${RUN}-dup-c` });
    if (first.status !== "proposal_created" || second.status !== "proposal_created") throw new Error("expected proposals");
    expect(second.proposal.id).toBe(first.proposal.id);
    expect(Number((await db.sql`select count(*)::int as n from proposals where batch_id = ${id}`)[0].n)).toBe(1);
    await a.confirmProposal(id, first.proposal.id, { confirmedValue: "30" });
    const ordersBefore = await draftOrders();
    const rev = (await persisted(id)).revision;
    await a.confirm(id, rev);
    await a.confirm(id, rev); // a double click / retried request
    expect(await draftOrders()).toBe(ordersBefore + 3); // one per retailer on s02, not six
    expect(Number((await db.sql`select count(*)::int as n from draft_orders where batch_id = ${id}`)[0].n)).toBe(3);
    const raju = await db.sql`select l.qnty from draft_orders o join draft_order_lines l on l.order_id = o.id where o.batch_id = ${id} and l.item_name = 'Colgate 100g'`;
    expect(raju.map((r) => Number(r.qnty))).toEqual([30]);
  });
});
