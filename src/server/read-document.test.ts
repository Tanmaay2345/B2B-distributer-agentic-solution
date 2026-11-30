import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { ExtractionError, type Extractor, type ExtractorInput } from "./ports";
import { BatchService } from "./service";
import { RuleBasedInterpreter } from "./voice/offline";

/**
 * "Read document" through the real route (D-045): reading starts only on this request, the
 * document is claimed before the answer (a second click starts nothing), a paid reader needs an
 * explicit confirmation, failures can be retried, and the result fills the review without
 * inventing values. Background work (`after`) is captured and run when the test says so.
 */

const background: (() => unknown)[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => void background.push(fn),
}));
const runBackground = async () => {
  while (background.length) await background.shift()!();
};

const f = (status: "present" | "missing" | "unclear", value: string | null = null, raw = value) => ({ status, value, raw });
/** A slip with one missing quantity and one unclear unit: these must stay missing/unclear, not be filled in. */
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    {
      retailer_name: f("present", "Sharma General Store"),
      delivery_date_or_instructions: f("missing"),
      rows: [
        { product_name: f("present", "Maggi 70g"), quantity: f("present", "10"), unit: f("present", "box"), selling_rate: f("missing"), discount_or_scheme: f("missing") },
        { product_name: f("present", "Tata Salt 1kg"), quantity: f("missing"), unit: f("unclear", null, "pk?"), selling_rate: f("missing"), discount_or_scheme: f("missing") },
      ],
    },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const BHARAT = { userId: "bharat", orgId: "org-b" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
const g = globalThis as unknown as { batchService?: BatchService };

let dir: string;
let extract: ReturnType<typeof vi.fn<(input: ExtractorInput) => Promise<ExtractionOutput>>>;

function useService(provider: string) {
  extract = vi.fn(async (_input: ExtractorInput) => SLIP);
  const extractor: Extractor = { provider, model: null, demo: provider === "synthetic", extract };
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor,
    interpreter: new RuleBasedInterpreter(),
  });
  g.batchService = core; // what the route handlers resolve through getService()
  return core;
}

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "read-doc-"));
  background.length = 0;
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function read(id: string, body: unknown = {}, actor = ANITA) {
  const { POST } = await import("@/app/api/batches/[id]/extract/route");
  const res = await POST(
    new Request("http://localhost/api/batches/x/extract", { method: "POST", headers: { "content-type": "application/json", "x-dev-user-id": actor.userId, "x-dev-org-id": actor.orgId }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  const json = await res.json();
  return { status: res.status, code: json.ok ? null : (json.error.code as string), data: json.data };
}

describe("Read document (explicit, after upload)", () => {
  it("starts only on request, claims the document before answering, and fills the review with what the document says", async () => {
    const core = useService("synthetic");
    const a = core.forActor(ANITA);
    const doc = await a.upload({ bytes: PNG, originalName: "slip.png" });
    expect(extract).not.toHaveBeenCalled();

    const first = await read(doc.id);
    expect(first).toMatchObject({ status: 200, data: { started: true, batch: { status: "extracting" } } });
    // A second click (or a retried request) while it is being read starts nothing.
    const second = await read(doc.id);
    expect(second).toMatchObject({ status: 200, data: { started: false, batch: { status: "extracting" } } });
    expect(background).toHaveLength(1);

    await runBackground();
    expect(extract).toHaveBeenCalledTimes(1);
    const view = await a.view(doc.id);
    expect(view.batch.status).toBe("in_review");
    const rows = view.batch.review!.rows;
    expect(rows.map((r) => r.productName.value)).toEqual(["Maggi 70g", "Tata Salt 1kg"]);
    // Nothing invented: the missing quantity stays missing, the unclear unit stays unclear with its raw reading.
    const salt = rows.find((r) => r.productName.value === "Tata Salt 1kg")!;
    expect(salt.quantity.status).toBe("missing");
    expect(salt.unit).toMatchObject({ status: "unclear", raw: "pk?" });
    expect(view.issues.filter((i) => i.severity === "blocking" && i.rowId === salt.id).map((i) => i.field).sort()).toEqual(["quantity", "unit"]);
    // Source file and extraction record kept; nothing approved, no order created.
    expect(await a.extraction(doc.id)).toMatchObject({ batchId: doc.id, provider: "synthetic" });
    expect((await a.document(doc.id)).bytes.length).toBe(PNG.length);
    expect(view.orders).toEqual([]);
    expect(view.batch.population).toBeNull();

    // Already read: another "Read document" starts nothing and changes nothing.
    expect(await read(doc.id)).toMatchObject({ status: 200, data: { started: false, batch: { status: "in_review" } } });
    expect(background).toHaveLength(0);
  });

  it("D-163: the offline PDF reader is free — no paid confirmation is asked, and the reading starts", async () => {
    const core = useService("pdf-text");
    expect(core.extractionInfo()).toMatchObject({ provider: "pdf-text", external: false });
    const doc = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    expect(await read(doc.id)).toMatchObject({ status: 200, data: { started: true } });
  });

  it("refuses a paid reader without confirmation (nothing changes), and reads after an explicit confirmation", async () => {
    const core = useService("gemini");
    const doc = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    const refused = await read(doc.id);
    expect(refused).toMatchObject({ status: 409, code: "PAID_CONFIRMATION_REQUIRED" });
    expect((await core.forActor(ANITA).view(doc.id)).batch.status).toBe("uploaded");
    expect(background).toHaveLength(0);
    expect(extract).not.toHaveBeenCalled();
    expect(await read(doc.id, { allowPaid: false })).toMatchObject({ status: 409, code: "PAID_CONFIRMATION_REQUIRED" });

    expect(await read(doc.id, { allowPaid: true })).toMatchObject({ status: 200, data: { started: true } });
    await runBackground();
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("a failed read is shown and can be retried safely", async () => {
    const core = useService("synthetic");
    extract.mockRejectedValueOnce(new ExtractionError("The photo is too blurry to read."));
    const a = core.forActor(ANITA);
    const doc = await a.upload({ bytes: PNG, originalName: "slip.png" });
    await read(doc.id);
    await runBackground();
    const failed = await a.view(doc.id);
    expect(failed.batch.status).toBe("extraction_failed");
    expect(failed.batch.extraction?.error).toBe("The photo is too blurry to read.");
    expect(failed.canRetryExtraction).toBe(true);

    expect(await read(doc.id)).toMatchObject({ status: 200, data: { started: true, batch: { status: "extracting" } } });
    await runBackground();
    expect((await a.view(doc.id)).batch.status).toBe("in_review");
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("is organisation-scoped and refuses unknown fields; a cancelled document is never read", async () => {
    const core = useService("synthetic");
    const a = core.forActor(ANITA);
    const doc = await a.upload({ bytes: PNG, originalName: "slip.png" });
    expect(await read(doc.id, {}, BHARAT)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect((await read(doc.id, { allowPaid: true, skipChecks: true })).status).toBe(400);
    await a.cancel(doc.id);
    expect(await read(doc.id)).toMatchObject({ status: 200, data: { started: false, batch: { status: "cancelled" } } });
    expect(background).toHaveLength(0);
    expect(extract).not.toHaveBeenCalled();
  });
});
