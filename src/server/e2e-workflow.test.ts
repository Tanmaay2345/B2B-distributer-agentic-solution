import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { ExtractorInput } from "./ports";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";

/**
 * The whole product, end to end through the real API routes (D-045/D-046): upload → explicit
 * read → review → manual correction → spoken inspection and change → exact-number confirmation
 * → approval → one draft order per retailer → audit trail. Offline: a synthetic reader, the echo
 * speech mock (the "audio" carries its own transcript), the rules interpreter, a temp store.
 */

const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
/** Two retailers; the second line's unit is missing on the slip (must be flagged, never guessed). */
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    {
      retailer_name: f("present", "Sharma General Store"),
      delivery_date_or_instructions: f("missing"),
      rows: [
        { product_name: f("present", "Maggi 70g"), quantity: f("present", "10"), unit: f("present", "box"), selling_rate: f("missing"), discount_or_scheme: f("missing") },
        { product_name: f("present", "Tata Salt 1kg"), quantity: f("present", "20"), unit: f("missing"), selling_rate: f("missing"), discount_or_scheme: f("missing") },
      ],
    },
    {
      retailer_name: f("present", "Gupta Kirana"),
      delivery_date_or_instructions: f("missing"),
      rows: [{ product_name: f("present", "Fortune Oil 1L"), quantity: f("present", "3"), unit: f("present", "pkt"), selling_rate: f("missing"), discount_or_scheme: f("missing") }],
    },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42]);
const g = globalThis as unknown as { batchService?: BatchService };
const headers = { "x-dev-user-id": ANITA.userId, "x-dev-org-id": ANITA.orgId };

let dir: string;
let core: BatchService;
let extract: ReturnType<typeof vi.fn<(input: ExtractorInput) => Promise<ExtractionOutput>>>;

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "e2e-"));
  background.length = 0;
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

async function json(res: Response) {
  const body = await res.json();
  return { status: res.status, code: body.ok ? null : (body.error.code as string), data: body.data };
}
const jsonPost = (body: unknown) => new Request("http://localhost/api", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
const get = () => new Request("http://localhost/api", { headers });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

describe("end to end: upload → read → review → voice → approval → draft orders", () => {
  it("runs the whole workflow through the real routes, with exactly the expected records", async () => {
    const batches = await import("@/app/api/batches/route");
    const batch = await import("@/app/api/batches/[id]/route");
    const extractRoute = await import("@/app/api/batches/[id]/extract/route");
    const edits = await import("@/app/api/batches/[id]/edits/route");
    const voice = await import("@/app/api/voice/transcriptions/route");
    const commands = await import("@/app/api/commands/route");
    const confirmProposal = await import("@/app/api/batches/[id]/proposals/[proposalId]/confirm/route");
    const approve = await import("@/app/api/batches/[id]/confirm/route");
    const audit = await import("@/app/api/batches/[id]/audit/route");

    // 1. Upload a synthetic slip: stored, not read.
    const form = new FormData();
    form.append("file", new Blob([PNG], { type: "image/png" }), "slip.png");
    const up = await json(await batches.POST(new Request("http://localhost/api/batches", { method: "POST", headers, body: form })));
    expect(up).toMatchObject({ status: 200, data: { status: "uploaded" } });
    const id = up.data.batchId as string;
    expect(extract).not.toHaveBeenCalled();

    // 2. Explicitly request reading (the spoken "read this document" only offers it).
    const say = async (text: string, extra: Record<string, unknown> = {}) => {
      const audio = new FormData();
      audio.append("audio", new Blob([textAsWav(text) as BlobPart], { type: "audio/wav" }), "c.wav");
      audio.append("batchId", id);
      const t = await json(await voice.POST(new Request("http://localhost/api/voice/transcriptions", { method: "POST", headers, body: audio })));
      expect(t.status).toBe(200);
      return json(await commands.POST(jsonPost({ transcriptionId: t.data.transcription.id, context: { batchId: id }, ...extra })));
    };
    expect((await say("read this document")).data).toMatchObject({ status: "read_offered", batchId: id });
    expect(extract).not.toHaveBeenCalled();
    expect((await json(await extractRoute.POST(jsonPost({}), params({ id })))).data).toMatchObject({ started: true, batch: { status: "extracting" } });
    expect((await json(await extractRoute.POST(jsonPost({}), params({ id })))).data).toMatchObject({ started: false }); // duplicate: no second read
    while (background.length) await background.shift()!();
    expect(extract).toHaveBeenCalledTimes(1);

    // 3. Extracted fields are shown; the missing unit is flagged, not guessed.
    let view = (await json(await batch.GET(get(), params({ id })))).data;
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review.groups.map((x: { retailerName: { value: string } }) => x.retailerName.value)).toEqual(["Sharma General Store", "Gupta Kirana"]);
    const salt = view.batch.review.rows.find((r: { productName: { value: string } }) => r.productName.value === "Tata Salt 1kg");
    expect(salt.unit.status).toBe("missing");
    expect(view.issues.some((i: { rowId: string; field: string; severity: string }) => i.rowId === salt.id && i.field === "unit" && i.severity === "blocking")).toBe(true);
    expect(view.proposed.canConfirm).toBe(false);

    // 4. Correct the missing value manually.
    const fixed = await json(await edits.POST(jsonPost({ op: { op: "set_row_field", rowId: salt.id, field: "unit", status: "present", value: "pkt" }, expectedRevision: view.batch.revision, requestId: "e2e-edit-0001" }), params({ id })));
    expect(fixed.status).toBe(200);

    // 5. Inspect by voice, then request a change by voice (a proposal; nothing applied yet).
    expect((await say("show me what information is missing")).data).toMatchObject({ status: "answer" });
    const proposal = await say("change the Maggi quantity for Sharma General Store to 12", { requestId: "e2e-cmd-0001" });
    expect(proposal.data).toMatchObject({ status: "proposal_created", proposal: { via: "voice", valueCheck: { field: "quantity", value: "12" } } });
    const pid = proposal.data.proposal.id as string;
    view = (await json(await batch.GET(get(), params({ id })))).data;
    expect(view.batch.review.rows.find((r: { productName: { value: string } }) => r.productName.value === "Maggi 70g").quantity.value).toBe(10);

    // 6. Confirm with the exact number (a bare confirm is refused); a repeated confirm changes nothing.
    expect(await json(await confirmProposal.POST(jsonPost({}), params({ id, proposalId: pid })))).toMatchObject({ status: 409, code: "CONFIRMATION_REQUIRED" });
    expect((await json(await confirmProposal.POST(jsonPost({ confirmedValue: "12" }), params({ id, proposalId: pid })))).data).toMatchObject({ status: "applied", alreadyDecided: false });
    expect((await json(await confirmProposal.POST(jsonPost({ confirmedValue: "12" }), params({ id, proposalId: pid })))).data).toMatchObject({ alreadyDecided: true });

    // 7. The backend has the updated data.
    view = (await json(await batch.GET(get(), params({ id })))).data;
    expect(view.batch.review.rows.find((r: { productName: { value: string } }) => r.productName.value === "Maggi 70g").quantity.value).toBe(12);
    expect(view.proposed.canConfirm).toBe(true);
    expect(view.orders).toEqual([]); // nothing created before approval

    // "Prepare the draft orders" by voice only asks; it never approves.
    expect((await say("prepare the draft orders")).data).toMatchObject({ status: "approval_requested" });
    expect((await json(await batch.GET(get(), params({ id })))).data.batch.status).toBe("in_review");

    // 8. Approve through the normal approval flow (a retry with the same revision creates nothing more).
    const revision = view.proposed.revision;
    const approved = await json(await approve.POST(jsonPost({ revision }), params({ id })));
    expect(approved.status).toBe(200);
    expect((await json(await approve.POST(jsonPost({ revision }), params({ id })))).status).toBe(200);

    // 9. One draft order per retailer, with exactly that retailer's lines (never merged).
    view = (await json(await batch.GET(get(), params({ id })))).data;
    expect(view.batch.status).toBe("populated");
    const orders = view.orders as { header: { partyName: string }; lines: { itemName: string; qnty: number; unit: string }[] }[];
    expect(orders.map((o) => o.header.partyName).sort()).toEqual(["Gupta Kirana", "Sharma General Store"]);
    const byParty = Object.fromEntries(orders.map((o) => [o.header.partyName, o.lines.map((l) => [l.itemName, l.qnty, l.unit])]));
    expect(byParty["Sharma General Store"]).toEqual([["Maggi 70g", 12, "box"], ["Tata Salt 1kg", 20, "packet"]]); // the typed "pkt" is normalised
    expect(byParty["Gupta Kirana"]).toEqual([["Fortune Oil 1L", 3, "packet"]]);

    // 10. Audit trail: every step recorded once; nothing unintended created.
    const events = (await json(await audit.GET(get(), params({ id })))).data.events as { action: string; actor: { via: string }; proposalId: string | null }[];
    const actions = events.map((e) => e.action);
    expect(actions.filter((a) => a === "document_uploaded")).toHaveLength(1);
    expect(actions.filter((a) => a === "approved")).toHaveLength(1);
    expect(actions.filter((a) => a === "draft_order_created")).toHaveLength(2);
    expect(events.filter((e) => e.action === "set_row_field").map((e) => e.actor.via).sort()).toEqual(["manual", "voice"]);
    expect(events.some((e) => e.action === "set_row_field" && e.proposalId === pid)).toBe(true);
    expect((await core.forActor(ANITA).list()).map((b) => b.id)).toEqual([id]); // no second document
    expect(extract).toHaveBeenCalledTimes(1);
  });
});
