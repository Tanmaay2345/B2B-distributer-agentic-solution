import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as editsRoute from "@/app/api/batches/[id]/edits/route";
import * as approveRoute from "@/app/api/batches/[id]/confirm/route";
import * as commandsRoute from "@/app/api/batches/[id]/commands/route";
import * as cancelRoute from "@/app/api/batches/[id]/clarifications/[clarificationId]/cancel/route";
import * as resolveRoute from "@/app/api/batches/[id]/clarifications/[clarificationId]/resolve/route";
import * as confirmProposalRoute from "@/app/api/batches/[id]/proposals/[proposalId]/confirm/route";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import { BatchService, CLARIFICATION_TTL_MS } from "./service";
import { RuleBasedInterpreter } from "./voice/offline";

/**
 * OPEN-Q44: a clarification keeps the understood action on the server and can be
 * answered by choosing a candidate. Real route handlers, isolated service, no network.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "6"), row("Maggi 70g", "10", "box")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "3")] },
    { retailer_name: f("present", "Sharma Traders"), delivery_date_or_instructions: f("missing"), rows: [row("Lux Soap 100g", "4", "box")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

type Actor = { userId: string; orgId: string };
const ANITA: Actor = { userId: "anita", orgId: "org-a" };
const RAVI: Actor = { userId: "ravi", orgId: "org-a" };
const BHARAT: Actor = { userId: "bharat", orgId: "org-b" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

const g = globalThis as unknown as { batchService?: BatchService };
let dir: string;
let clock: Date;
let core: BatchService;

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "clarify-"));
  clock = new Date("2026-10-22T09:00:00.000Z");
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
  g.batchService = core;
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(handler: Handler, params: Record<string, string>, body: unknown, actor: Actor = ANITA) {
  const res = await handler(
    new Request("http://localhost/api/test", {
      method: "POST",
      headers: { "content-type": "application/json", "x-dev-user-id": actor.userId, "x-dev-org-id": actor.orgId },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve(params) },
  );
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
}
const command = (id: string, text: string, actor?: Actor) => call(commandsRoute.POST as Handler, { id }, { text }, actor);
const resolve = (id: string, clarificationId: string, candidateId: string, actor?: Actor) => call(resolveRoute.POST as Handler, { id, clarificationId }, { candidateId }, actor);
const cancel = (id: string, clarificationId: string, actor?: Actor) => call(cancelRoute.POST as Handler, { id, clarificationId }, {}, actor);

async function reviewed(n = 1) {
  const s = core.forActor(ANITA);
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  return s.runExtraction(b.id);
}
const snapshot = async (id: string) => JSON.stringify((await core.forActor(ANITA).view(id)).batch.review);
const pendingProposals = async (id: string) => (await core.forActor(ANITA).openProposals(id)).proposals.length;
const candidate = (data: { candidates: { id: string; label: string }[] }, label: string) => data.candidates.find((c) => c.label === label)!.id;

describe("clarification keeps the understood action (OPEN-Q44)", () => {
  it("returns what was understood, what is missing, and a handle to answer it", async () => {
    const b = await reviewed();
    const r = await command(b.id, "change the Fortune Oil quantity to 9");
    expect(r.data).toMatchObject({
      status: "clarification_required",
      slot: "product",
      reason: "ambiguous",
      understood: "Change the quantity of “Fortune Oil” to “9”",
      action: { action: "update_order_line", product: "Fortune Oil", field: "quantity", new_value: "9" },
      clarificationId: expect.any(String),
    });
    expect(r.data.candidates.map((c: { label: string }) => c.label).sort()).toEqual(["Fortune Oil 1L — Gupta Kirana", "Fortune Oil 1L — Sharma General Store"]);
  });

  it("answering with a candidate resumes the same action as a proposal; nothing changes until it is confirmed", async () => {
    const b = await reviewed();
    const before = await snapshot(b.id);
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    const gupta = candidate(q, "Fortune Oil 1L — Gupta Kirana");
    const r = await resolve(b.id, q.clarificationId, gupta);
    expect(r.status).toBe(200);
    expect(r.data.status).toBe("proposal_created");
    expect(r.data.proposal.ops).toEqual([{ op: "set_row_field", rowId: gupta, field: "quantity", status: "present", value: "9" }]);
    expect(r.data.proposal.requiresConfirmation).toBe(true);
    expect(r.data.proposal.via).toBe("text_command");
    expect(r.data.proposal.transcript).toBe("change the Fortune Oil quantity to 9");
    expect(await snapshot(b.id)).toBe(before);

    // Without the exact number a typed quantity change is refused (D-033); with it, it applies.
    expect((await call(confirmProposalRoute.POST as Handler, { id: b.id, proposalId: r.data.proposal.id }, {})).status).toBe(409);
    expect((await call(confirmProposalRoute.POST as Handler, { id: b.id, proposalId: r.data.proposal.id }, { confirmedValue: "9" })).status).toBe(200);
    const rows = (await core.forActor(ANITA).view(b.id)).batch.review!.rows.filter((x) => x.productName.value === "Fortune Oil 1L");
    expect(rows.map((x) => x.quantity.value).sort()).toEqual([6, 9]); // only the chosen line changed
    expect((await core.forActor(ANITA).audit(b.id)).map((e) => e.action)).toEqual(expect.arrayContaining(["clarification_requested", "clarification_answered", "proposal_created", "set_row_field"]));
  });

  it("asks a focused follow-up when the answer leaves another part ambiguous, then resumes", async () => {
    const b = await reviewed();
    const q1 = (await command(b.id, "move Fortune Oil to Sharma")).data;
    expect(q1.slot).toBe("product");
    const r1 = await resolve(b.id, q1.clarificationId, candidate(q1, "Fortune Oil 1L — Gupta Kirana"));
    expect(r1.data).toMatchObject({ status: "clarification_required", slot: "to_retailer", reason: "ambiguous", understood: "Move “Fortune Oil 1L” to “Sharma”" });
    expect(r1.data.clarificationId).not.toBe(q1.clarificationId);
    expect(r1.data.candidates.map((c: { label: string }) => c.label).sort()).toEqual(["Sharma General Store", "Sharma Traders"]);
    expect(await pendingProposals(b.id)).toBe(0);

    const r2 = await resolve(b.id, r1.data.clarificationId, candidate(r1.data, "Sharma Traders"));
    expect(r2.data.status).toBe("proposal_created");
    expect(r2.data.proposal.ops[0]).toMatchObject({ op: "move_row", toGroupId: candidate(r1.data, "Sharma Traders") });
  });

  it("a retried identical answer returns the same proposal and creates nothing new; a different answer is refused", async () => {
    const b = await reviewed();
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    const gupta = candidate(q, "Fortune Oil 1L — Gupta Kirana");
    const [one, two] = await Promise.all([resolve(b.id, q.clarificationId, gupta), resolve(b.id, q.clarificationId, gupta)]);
    const ok = [one, two].filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    const again = await resolve(b.id, q.clarificationId, gupta);
    expect(again.data.proposal.id).toBe(ok[0].data.proposal.id);
    expect(await pendingProposals(b.id)).toBe(1);
    expect(await resolve(b.id, q.clarificationId, candidate(q, "Fortune Oil 1L — Sharma General Store"))).toMatchObject({ status: 409, code: "CLARIFICATION_CLOSED" });
  });

  it("refuses an answer that is not one of the offered options", async () => {
    const b = await reviewed();
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    const maggiId = b.review!.rows.find((r) => r.productName.value === "Maggi 70g")!.id;
    expect(await resolve(b.id, q.clarificationId, maggiId)).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
    expect(await call(resolveRoute.POST as Handler, { id: b.id, clarificationId: q.clarificationId }, { candidateId: maggiId, action: { action: "remove_order_line", product: "Maggi" } })).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    expect(await pendingProposals(b.id)).toBe(0);
  });

  it("a cancelled clarification cannot be answered; cancelling again is harmless", async () => {
    const b = await reviewed();
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    expect((await cancel(b.id, q.clarificationId)).data).toEqual({ status: "cancelled", alreadyCancelled: false });
    expect((await cancel(b.id, q.clarificationId)).data).toEqual({ status: "cancelled", alreadyCancelled: true });
    expect(await resolve(b.id, q.clarificationId, q.candidates[0].id)).toMatchObject({ status: 409, code: "CLARIFICATION_CLOSED" });
    expect(await pendingProposals(b.id)).toBe(0);
  });

  it("an expired clarification cannot be answered", async () => {
    const b = await reviewed();
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    clock = new Date(clock.getTime() + CLARIFICATION_TTL_MS + 1000);
    expect(await resolve(b.id, q.clarificationId, q.candidates[0].id)).toMatchObject({ status: 409, code: "CLARIFICATION_CLOSED" });
    expect(await pendingProposals(b.id)).toBe(0);
    expect((await core.forActor(ANITA).audit(b.id)).some((e) => e.action === "clarification_expired")).toBe(true);
  });

  it("refuses an answer after the document changed, and after approval", async () => {
    const b = await reviewed();
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    await call(editsRoute.POST as Handler, { id: b.id }, { op: { op: "set_row_field", rowId: b.review!.rows[1].id, field: "quantity", status: "present", value: "11" }, expectedRevision: b.revision });
    expect(await resolve(b.id, q.clarificationId, q.candidates[0].id)).toMatchObject({ status: 409, code: "STALE_CLARIFICATION" });

    const b2 = await reviewed(2);
    const q2 = (await command(b2.id, "change the Fortune Oil quantity to 9")).data;
    expect((await call(approveRoute.POST as Handler, { id: b2.id }, { revision: b2.revision })).status).toBe(200);
    expect(await resolve(b2.id, q2.clarificationId, q2.candidates[0].id)).toMatchObject({ status: 409, code: "STALE_CLARIFICATION" });
    expect(await pendingProposals(b.id)).toBe(0);
  });

  it("only the person who gave the instruction can answer or cancel; other organisations and documents see nothing", async () => {
    const b = await reviewed();
    const other = await reviewed(2);
    const q = (await command(b.id, "change the Fortune Oil quantity to 9")).data;
    const cid = q.candidates[0].id;
    expect(await resolve(b.id, q.clarificationId, cid, RAVI)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await cancel(b.id, q.clarificationId, RAVI)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await resolve(b.id, q.clarificationId, cid, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await resolve(other.id, q.clarificationId, cid)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await resolve(b.id, "no-such-question", cid)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect((await resolve(b.id, q.clarificationId, cid)).data.status).toBe("proposal_created"); // the instruction's author still can
  });

  it("keeps no context when nothing matched (the employee rephrases)", async () => {
    const b = await reviewed();
    const r = await command(b.id, "change the Parle-G quantity to 9");
    expect(r.data).toMatchObject({ status: "clarification_required", reason: "not_found", clarificationId: null, candidates: [] });
    expect(r.data.understood).toBe("Change the quantity of “Parle-G” to “9”");
  });
});
