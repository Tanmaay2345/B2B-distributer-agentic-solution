import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as batchesRoute from "@/app/api/batches/route";
import * as approveRoute from "@/app/api/batches/[id]/confirm/route";
import * as batchRoute from "@/app/api/batches/[id]/route";
import * as cancelRoute from "@/app/api/batches/[id]/cancel/route";
import * as commandsRoute from "@/app/api/batches/[id]/commands/route";
import * as editsRoute from "@/app/api/batches/[id]/edits/route";
import * as listProposalsRoute from "@/app/api/batches/[id]/proposals/route";
import * as confirmProposalRoute from "@/app/api/batches/[id]/proposals/[proposalId]/confirm/route";
import * as rejectProposalRoute from "@/app/api/batches/[id]/proposals/[proposalId]/reject/route";
import type { Proposal } from "@/domain/actions";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import type { ExtractorInput } from "./ports";
import { BatchService, PROPOSAL_TTL_MS } from "./service";
import { RuleBasedInterpreter } from "./voice/offline";

const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));

/**
 * Bypass tests: the real Next.js route handlers are called directly with raw
 * requests (no UI), so every rule checked here is enforced by the backend itself.
 * The service is an isolated instance (temp dir, controllable clock); no network.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "6"), row("Maggi 70g", "10", "box")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "3"), row("Tata Salt 1kg", "20")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

type Actor = { userId: string; orgId: string };
const ANITA: Actor = { userId: "anita", orgId: "org-a" };
const RAVI: Actor = { userId: "ravi", orgId: "org-a" }; // same organisation, different user
const BHARAT: Actor = { userId: "bharat", orgId: "org-b" }; // other organisation
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

const g = globalThis as unknown as { batchService?: BatchService };
let dir: string;
let clock: Date;
let core: BatchService;

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "routes-"));
  clock = new Date("2026-10-22T09:00:00.000Z");
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
  g.batchService = core; // what the route handlers resolve through getService()
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(handler: Handler, params: Record<string, string>, body?: unknown, actor: Actor = ANITA) {
  const res = await handler(
    new Request("http://localhost/api/test", {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-dev-user-id": actor.userId, "x-dev-org-id": actor.orgId },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve(params) },
  );
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
}
const approve = (id: string, revision: unknown, actor?: Actor) => call(approveRoute.POST as Handler, { id }, { revision }, actor);
const view = (id: string, actor?: Actor) => call(batchRoute.GET as Handler, { id }, undefined, actor);
// Typed quantity changes are applied only with the exact number confirmed (D-033); every proposal here sets Maggi to 12.
const confirmP = (id: string, proposalId: string, actor?: Actor) => call(confirmProposalRoute.POST as Handler, { id, proposalId }, { confirmedValue: "12" }, actor);
const rejectP = (id: string, proposalId: string, actor?: Actor) => call(rejectProposalRoute.POST as Handler, { id, proposalId }, {}, actor);
const command = (id: string, text: string, actor?: Actor) => call(commandsRoute.POST as Handler, { id }, { text }, actor);
const listProposals = (id: string, actor?: Actor) => call(listProposalsRoute.GET as Handler, { id }, undefined, actor);

/** Simulates a page reload after a server restart: a brand-new service over the same stored files. */
function restart() {
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
  g.batchService = core;
}

async function reviewed(actor: Actor = ANITA, n = 1) {
  const s = core.forActor(actor);
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  return s.runExtraction(b.id);
}
async function proposeMaggi(id: string, qty: number, actor: Actor = ANITA): Promise<Proposal> {
  const r = await command(id, `change the Maggi quantity for Sharma General Store to ${qty}`, actor);
  expect(r.data.status).toBe("proposal_created");
  return r.data.proposal;
}
const maggi = async (id: string) => (await core.forActor(ANITA).view(id)).batch.review!.rows.find((r) => r.productName.value === "Maggi 70g")!.quantity.value;
const orderCount = async (id: string) => (await core.forActor(ANITA).view(id)).orders.length;

describe("approval endpoint, called directly", () => {
  it("approves the current revision: one draft per retailer, audited", async () => {
    const b = await reviewed();
    const r = await approve(b.id, b.revision);
    expect(r.status).toBe(200);
    expect(r.data.batch.status).toBe("populated");
    expect(r.data.orders).toHaveLength(2);
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.action === "draft_order_created")).toHaveLength(2);
  });

  it("is idempotent: a repeated approval of the same revision creates nothing new", async () => {
    const b = await reviewed();
    const first = await approve(b.id, b.revision);
    const again = await approve(b.id, b.revision);
    expect(again.status).toBe(200);
    expect(again.data.orders.map((o: { id: string }) => o.id)).toEqual(first.data.orders.map((o: { id: string }) => o.id));
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.action === "draft_order_created")).toHaveLength(2);
  });

  it("creates exactly one set of drafts when approvals race", async () => {
    const b = await reviewed();
    const results = await Promise.all(Array.from({ length: 5 }, () => approve(b.id, b.revision)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await orderCount(b.id)).toBe(2);
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.action === "approved")).toHaveLength(1);
  });

  it("refuses a stale or future revision and creates nothing", async () => {
    const b = await reviewed();
    const rows = b.review!.rows;
    await call(editsRoute.POST as Handler, { id: b.id }, { op: { op: "set_row_field", rowId: rows[0].id, field: "quantity", status: "present", value: "7" }, expectedRevision: b.revision });
    expect(await approve(b.id, b.revision)).toMatchObject({ status: 409, code: "STALE_REVISION" });
    expect(await approve(b.id, b.revision + 5)).toMatchObject({ status: 409, code: "STALE_REVISION" });
    expect(await orderCount(b.id)).toBe(0);
  });

  it("refuses re-approval with a different revision once drafts exist", async () => {
    const b = await reviewed();
    await approve(b.id, b.revision);
    expect(await approve(b.id, b.revision - 1)).toMatchObject({ status: 409, code: "ALREADY_POPULATED" });
    expect(await orderCount(b.id)).toBe(2);
  });

  it("refuses approval while blocking issues exist", async () => {
    const b = await reviewed();
    const added = await call(editsRoute.POST as Handler, { id: b.id }, { op: { op: "add_group" }, expectedRevision: b.revision }); // unnamed retailer
    expect(added.status).toBe(200);
    expect(await approve(b.id, b.revision + 1)).toMatchObject({ status: 422, code: "BLOCKING_ISSUES" });
    expect(await orderCount(b.id)).toBe(0);
  });

  it("refuses approval of a cancelled document", async () => {
    const b = await reviewed();
    await call(cancelRoute.POST as Handler, { id: b.id }, {});
    expect(await approve(b.id, b.revision)).toMatchObject({ status: 409, code: "INVALID_STATE" });
  });

  it("rejects malformed approval requests without changing anything", async () => {
    const b = await reviewed();
    expect(await approve(b.id, "1")).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(await approve(b.id, -1)).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(await call(approveRoute.POST as Handler, { id: b.id }, {})).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(await call(approveRoute.POST as Handler, { id: b.id }, "{not json")).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(await orderCount(b.id)).toBe(0);
  });

  it("does not let another organisation approve or even see the document", async () => {
    const b = await reviewed();
    expect(await approve(b.id, b.revision, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await view(b.id, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await orderCount(b.id)).toBe(0);
  });

  it("lets another member of the same organisation approve (OPEN-Q36)", async () => {
    const b = await reviewed();
    expect((await approve(b.id, b.revision, RAVI)).status).toBe(200);
  });

  it("refuses every request when no sign-in is configured", async () => {
    const b = await reviewed();
    vi.stubEnv("AUTH_MODE", "none");
    expect(await approve(b.id, b.revision)).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    vi.stubEnv("AUTH_MODE", "dev");
    expect(await orderCount(b.id)).toBe(0);
  });

  it("approval with an undecided proposal: drafts use only applied values; the proposal can no longer be applied", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    expect((await approve(b.id, b.revision)).status).toBe(200);
    const drafts = (await core.forActor(ANITA).view(b.id)).orders;
    expect(drafts.flatMap((o) => o.lines).find((l) => l.itemName === "Maggi 70g")!.qnty).toBe(10);
    expect(await confirmP(b.id, p.id)).toMatchObject({ status: 409, code: "STALE_PROPOSAL" });
    expect(await maggi(b.id)).toBe(10);
  });
});

describe("proposal endpoints, called directly", () => {
  it("applies a proposal exactly once; a repeat reports alreadyDecided and changes nothing", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    const first = await confirmP(b.id, p.id);
    expect(first).toMatchObject({ status: 200, data: { status: "applied", alreadyDecided: false } });
    const again = await confirmP(b.id, p.id);
    expect(again).toMatchObject({ status: 200, data: { status: "applied", alreadyDecided: true } });
    expect(again.data.view.batch.revision).toBe(b.revision + 1);
  });

  it("does not apply a proposal through another document's URL", async () => {
    const one = await reviewed(ANITA, 1);
    const two = await reviewed(ANITA, 2);
    const p = await proposeMaggi(one.id, 12);
    expect(await confirmP(two.id, p.id)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await maggi(one.id)).toBe(10);
    expect(await maggi(two.id)).toBe(10);
  });

  it("does not let another organisation confirm or reject a proposal", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    expect(await confirmP(b.id, p.id, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await rejectP(b.id, p.id, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await maggi(b.id)).toBe(10);
  });

  it("does not let another user apply or reject someone else's proposal", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12, ANITA);
    expect(await confirmP(b.id, p.id, RAVI)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await rejectP(b.id, p.id, RAVI)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await maggi(b.id)).toBe(10);
    expect((await confirmP(b.id, p.id, ANITA)).status).toBe(200); // the creator still can
  });

  it("returns NOT_FOUND for unknown or malformed proposal ids", async () => {
    const b = await reviewed();
    expect(await confirmP(b.id, "does-not-exist")).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await confirmP(b.id, "../../etc/passwd")).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("refuses an expired proposal", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    clock = new Date(clock.getTime() + PROPOSAL_TTL_MS + 1000);
    expect(await confirmP(b.id, p.id)).toMatchObject({ status: 409, code: "PROPOSAL_CLOSED" });
    expect(await maggi(b.id)).toBe(10);
  });

  it("refuses a stale proposal after the document changed", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    await call(editsRoute.POST as Handler, { id: b.id }, { op: { op: "set_row_field", rowId: b.review!.rows[0].id, field: "quantity", status: "present", value: "7" }, expectedRevision: b.revision });
    expect(await confirmP(b.id, p.id)).toMatchObject({ status: 409, code: "STALE_PROPOSAL" });
    expect(await maggi(b.id)).toBe(10);
  });

  it("refuses to apply a rejected proposal", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    expect((await rejectP(b.id, p.id)).status).toBe(200);
    expect(await confirmP(b.id, p.id)).toMatchObject({ status: 409, code: "PROPOSAL_CLOSED" });
    expect(await maggi(b.id)).toBe(10);
  });
});

describe("OPEN-Q45: undecided proposals survive a reload", () => {
  it("restores the caller's proposal with its full context after a restart, and applies it only on confirmation", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    restart();
    const listed = await listProposals(b.id);
    expect(listed.status).toBe(200);
    expect(listed.data.proposals).toHaveLength(1);
    const restored = listed.data.proposals[0] as Proposal;
    expect(restored).toMatchObject({ id: p.id, status: "pending", baseRevision: b.revision, transcript: p.transcript });
    expect(restored.preview).toEqual(p.preview); // question, confirm label and before/after changes
    expect(await maggi(b.id)).toBe(10); // listing never applies anything

    expect((await confirmP(b.id, restored.id)).data).toMatchObject({ status: "applied", alreadyDecided: false });
    expect(await maggi(b.id)).toBe(12);
    expect((await listProposals(b.id)).data.proposals).toHaveLength(0);
  });

  it("a retried Apply on a restored proposal changes the data only once", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    restart();
    const [one, two] = await Promise.all([confirmP(b.id, p.id), confirmP(b.id, p.id)]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect([one.data.alreadyDecided, two.data.alreadyDecided].sort()).toEqual([false, true]);
    expect((await view(b.id)).data.batch.revision).toBe(b.revision + 1);
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.action === "set_row_field")).toHaveLength(1);
  });

  it("reports an expired proposal as closed, never as restorable, and refuses to apply it", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    restart();
    clock = new Date(clock.getTime() + PROPOSAL_TTL_MS + 1000);
    const listed = await listProposals(b.id);
    expect(listed.data.proposals).toHaveLength(0);
    expect(listed.data.closed).toEqual([expect.objectContaining({ id: p.id, status: "expired" })]);
    expect(await confirmP(b.id, p.id)).toMatchObject({ status: 409, code: "PROPOSAL_CLOSED" });
    expect(await maggi(b.id)).toBe(10);
    // Closing is recorded once, however often the list is loaded.
    await listProposals(b.id);
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.action === "proposal_expired")).toHaveLength(1);
    expect((await listProposals(b.id)).data.closed).toHaveLength(0);
  });

  it("reports a proposal made stale by a later change as closed and refuses to apply it", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    await call(editsRoute.POST as Handler, { id: b.id }, { op: { op: "set_row_field", rowId: b.review!.rows[0].id, field: "quantity", status: "present", value: "7" }, expectedRevision: b.revision });
    restart();
    const listed = await listProposals(b.id);
    expect(listed.data.proposals).toHaveLength(0);
    expect(listed.data.closed).toEqual([expect.objectContaining({ id: p.id, status: "superseded" })]);
    expect(await confirmP(b.id, p.id)).toMatchObject({ status: 409, code: "PROPOSAL_CLOSED" });
    expect(await maggi(b.id)).toBe(10);
  });

  it("closes proposals that were open when the document was approved", async () => {
    const b = await reviewed();
    const p = await proposeMaggi(b.id, 12);
    await approve(b.id, b.revision);
    expect((await listProposals(b.id)).data.closed).toEqual([expect.objectContaining({ id: p.id, status: "superseded" })]);
  });

  it("restores a destructive manual edit waiting for confirmation, and a rejected one is gone", async () => {
    const b = await reviewed();
    const del = await call(editsRoute.POST as Handler, { id: b.id }, { op: { op: "delete_row", rowId: b.review!.rows[0].id }, expectedRevision: b.revision });
    expect(del.data.status).toBe("proposal_created");
    restart();
    const listed = await listProposals(b.id);
    expect(listed.data.proposals.map((x: Proposal) => x.id)).toEqual([del.data.proposal.id]);
    expect((await rejectP(b.id, del.data.proposal.id)).status).toBe(200);
    expect((await listProposals(b.id)).data.proposals).toHaveLength(0);
    expect((await view(b.id)).data.batch.review.rows).toHaveLength(4);
  });

  it("lists only the caller's own proposals; other organisations get NOT_FOUND", async () => {
    const b = await reviewed();
    await proposeMaggi(b.id, 12, ANITA);
    expect((await listProposals(b.id, RAVI)).data).toEqual({ proposals: [], closed: [] });
    expect(await listProposals(b.id, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await listProposals("no-such-document")).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });
});


describe("repeated cancellation through the route (Phase 2 guarantee, D-027/P-026)", () => {
  it("sequential and concurrent cancels all succeed and record one cancellation; edits and approval are then refused", async () => {
    const b = await reviewed();
    const cancel = () => call(cancelRoute.POST as Handler, { id: b.id }, {});
    expect((await cancel()).data).toMatchObject({ status: "cancelled", alreadyCancelled: false });
    const again = await Promise.all([cancel(), cancel(), cancel()]);
    expect(again.map((r) => [r.status, r.data.alreadyCancelled])).toEqual([[200, true], [200, true], [200, true]]);
    expect((await core.forActor(ANITA).audit(b.id)).filter((e) => e.action === "cancelled")).toHaveLength(1);
    expect(await approve(b.id, b.revision)).toMatchObject({ status: 409, code: "INVALID_STATE" });
    expect(await command(b.id, "change the Maggi quantity for Sharma General Store to 12")).toMatchObject({ status: 409, code: "INVALID_STATE" });
    expect(await call(cancelRoute.POST as Handler, { id: b.id }, {}, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });
});

describe("upload stores the document and starts reading it (D-083)", () => {
  it("POST /api/batches answers 'extracting' and the reader runs once, in the background", async () => {
    const fixture = new FixtureExtractor(SLIP);
    const extract = vi.fn(async (_input: ExtractorInput) => fixture.extract());
    core = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo: new JsonFileRepository(path.join(dir, "db.json")),
      extractor: { provider: "spy", model: null, demo: true, extract },
      interpreter: new RuleBasedInterpreter(),
      now: () => clock,
    });
    g.batchService = core;
    const form = new FormData();
    form.append("file", new Blob([PNG(7)], { type: "image/png" }), "slip.png");
    const res = await batchesRoute.POST(new Request("http://localhost/api/batches", { method: "POST", body: form, headers: { "x-dev-user-id": ANITA.userId, "x-dev-org-id": ANITA.orgId } }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.status).toBe("extracting");
    expect(extract).not.toHaveBeenCalled(); // not before the answer
    while (background.length) await background.shift()!();
    expect(extract).toHaveBeenCalledTimes(1);
    const after = await view(json.data.batchId);
    expect(after.data.batch.status).toBe("in_review");
    expect(after.data.orders).toEqual([]);
    expect((await core.forActor(ANITA).audit(json.data.batchId)).map((e) => e.action)).toEqual(expect.arrayContaining(["document_uploaded", "document_understood"]));
    // Listed for its organisation with its real status, not for another one.
    const listed = await call(batchesRoute.GET as Handler, {});
    expect(listed.data.batches).toEqual([expect.objectContaining({ id: json.data.batchId, status: "in_review", originalName: "slip.png" })]);
    expect((await call(batchesRoute.GET as Handler, {}, undefined, BHARAT)).data.batches).toEqual([]);
  });

  it("read=later stores the document without reading it, for the assistant to start (no reader call, status uploaded)", async () => {
    const extract = vi.fn(async (_input: ExtractorInput) => new FixtureExtractor(SLIP).extract());
    core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: { provider: "spy", model: null, demo: true, extract }, interpreter: new RuleBasedInterpreter(), now: () => clock });
    g.batchService = core;
    const form = new FormData();
    form.append("file", new Blob([PNG(8)], { type: "image/png" }), "later.png");
    form.append("read", "later");
    const res = await batchesRoute.POST(new Request("http://localhost/api/batches", { method: "POST", body: form, headers: { "x-dev-user-id": ANITA.userId, "x-dev-org-id": ANITA.orgId } }));
    const json = await res.json();
    expect(json.data).toMatchObject({ status: "uploaded", readDeferred: true });
    while (background.length) await background.shift()!();
    expect(extract).not.toHaveBeenCalled();
    expect((await view(json.data.batchId)).data.batch.status).toBe("uploaded");
  });
});
