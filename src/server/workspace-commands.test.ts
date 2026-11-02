import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textAsWav } from "@/lib/wav";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { ExtractorInput } from "./ports";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";

/**
 * Commands outside a document under review (D-046), through the real route: navigation, the
 * OFFER to read, the hand-off to the agent, "open the document first" for commands that need a
 * target, and delegation to the per-document flow for a document in review. Nothing here may
 * change data except proposals made by the per-document flow, which still need confirmation.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "box") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Maggi 70g", "10")] }],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const RAVI = { userId: "ravi", orgId: "org-a" };
const BHARAT = { userId: "bharat", orgId: "org-b" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const g = globalThis as unknown as { batchService?: BatchService };

let dir: string;
let core: BatchService;
let extract: ReturnType<typeof vi.fn<(input: ExtractorInput) => Promise<ExtractionOutput>>>;

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "ws-cmd-"));
  extract = vi.fn(async (_input: ExtractorInput) => SLIP);
  core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: { provider: "synthetic", model: null, demo: true, extract },
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
  });
  g.batchService = core;
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function command(body: unknown, actor = ANITA) {
  const { POST } = await import("@/app/api/commands/route");
  const res = await POST(new Request("http://localhost/api/commands", { method: "POST", headers: { "content-type": "application/json", "x-dev-user-id": actor.userId, "x-dev-org-id": actor.orgId }, body: JSON.stringify(body) }));
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
}
const snapshot = async () => JSON.stringify(await core.forActor(ANITA).list());

describe("workspace commands (no document in review)", () => {
  it("navigates without reading or changing anything", async () => {
    await core.forActor(ANITA).upload({ bytes: PNG(1), originalName: "a.png" });
    const before = await snapshot();
    expect((await command({ text: "Show documents that need review" })).data).toMatchObject({ status: "navigate", to: "needs_review" });
    expect((await command({ text: "what needs review" })).data).toMatchObject({ status: "navigate", to: "needs_review" }); // outside a document: the list
    expect((await command({ text: "go to the upload page" })).data).toMatchObject({ status: "navigate", to: "upload" });
    expect((await command({ text: "show documents" })).data).toMatchObject({ status: "navigate", to: "documents" });
    // D-062: the order list (optionally one retailer's, as said) and the retailer list.
    expect((await command({ text: "Show the pending orders for Raju General Store." })).data).toMatchObject({ status: "navigate", to: "orders", retailer: "Raju General Store" });
    expect((await command({ text: "show orders" })).data).toEqual({ status: "navigate", to: "orders", transcript: "show orders" });
    expect((await command({ text: "show me the retailers" })).data).toMatchObject({ status: "navigate", to: "retailers" });
    expect(await snapshot()).toBe(before);
    expect(extract).not.toHaveBeenCalled();
  });

  it("'read this document' is only OFFERED for an unread document; nothing is read", async () => {
    const doc = await core.forActor(ANITA).upload({ bytes: PNG(2), originalName: "slip.png" });
    const r = await command({ text: "Read this document", context: { batchId: doc.id } });
    expect(r.data).toEqual({ status: "read_offered", batchId: doc.id, documentName: "slip.png", transcript: "Read this document" });
    expect((await core.forActor(ANITA).view(doc.id)).batch.status).toBe("uploaded");
    expect(extract).not.toHaveBeenCalled();
    // Without a document on screen the target is asked for, never guessed.
    expect((await command({ text: "Read this document" })).data).toMatchObject({ status: "needs_document" });
  });

  it("asks for the document when a change has no target; the agent task is handed to the agent", async () => {
    expect((await command({ text: "change the Maggi quantity to 10" })).data).toMatchObject({ status: "needs_document" });
    expect((await command({ text: "undo the last change" })).data).toMatchObject({ status: "needs_document" });
    expect((await command({ text: "prepare the draft orders" })).data).toMatchObject({ status: "agent_task", transcriptionId: null });
    expect((await command({ text: "send the invoice to Sharma" })).data).toMatchObject({ status: "unsupported" });
    expect((await command({ text: "sing a song" })).data).toMatchObject({ status: "unsupported" });
  });

  it("is organisation- and user-scoped; malformed requests are refused", async () => {
    const doc = await core.forActor(ANITA).upload({ bytes: PNG(3), originalName: "slip.png" });
    expect(await command({ text: "read this document", context: { batchId: doc.id } }, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    const t = await core.forActor(ANITA).transcribe({ audio: textAsWav("show documents that need review") });
    expect((await command({ transcriptionId: t.id })).data).toMatchObject({ status: "navigate", to: "needs_review", transcript: "show documents that need review" });
    expect(await command({ transcriptionId: t.id }, RAVI)).toMatchObject({ status: 403, code: "FORBIDDEN" }); // someone else's recording
    expect(await command({ transcriptionId: t.id }, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect((await command({ text: "show documents", transcriptionId: t.id })).status).toBe(400);
    expect((await command({ text: "show documents", skipChecks: true })).status).toBe(400);
    expect((await command({})).status).toBe(400);
  });
});

describe("workspace commands on a document in review use the per-document flow", () => {
  it("a change becomes a proposal that still needs the exact number; read/prepare are answered, not executed", async () => {
    const a = core.forActor(ANITA);
    const doc = await a.runExtraction((await a.upload({ bytes: PNG(4), originalName: "slip.png" })).id);
    const revision = doc.revision;
    const r = await command({ text: "change the Maggi quantity for Sharma General Store to 12", context: { batchId: doc.id }, requestId: "ws-req-0001" });
    expect(r.data).toMatchObject({ status: "proposal_created", proposal: { requiresConfirmation: true, valueCheck: { field: "quantity", value: "12" } } });
    expect((await a.view(doc.id)).batch.revision).toBe(revision); // nothing applied yet
    const again = await command({ text: "change the Maggi quantity for Sharma General Store to 12", context: { batchId: doc.id }, requestId: "ws-req-0001" });
    expect(again.data.proposal.id).toBe(r.data.proposal.id); // a retried request makes no second proposal
    expect((await a.openProposals(doc.id)).proposals).toHaveLength(1);
    expect(await a.confirmProposal(doc.id, r.data.proposal.id).catch((e) => e.code)).toBe("CONFIRMATION_REQUIRED");

    expect((await command({ text: "read this document", context: { batchId: doc.id } })).data).toMatchObject({ status: "unsupported", reason: expect.stringMatching(/already been read/) });
    const prep = await command({ text: "prepare the draft orders", context: { batchId: doc.id } });
    expect(prep.data).toMatchObject({ status: "approval_requested" });
    expect((await a.view(doc.id)).batch.status).toBe("in_review"); // never approved by a command
    expect((await a.view(doc.id)).orders).toEqual([]);
    expect((await command({ text: "show documents that need review", context: { batchId: doc.id } })).data).toMatchObject({ status: "navigate", to: "needs_review" });
  });
});
