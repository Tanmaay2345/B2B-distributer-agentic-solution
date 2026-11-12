import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { DEMO_SAMPLE, FixtureExtractor } from "./extractors/fixture";
import type { ReviewOp } from "@/domain/review";
import { ExtractionError, type BatchRepository, type DocumentStorage, type Extractor } from "./ports";
import { BatchService, MAX_IMAGE_BYTES, ServiceError } from "./service";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const png = (salt: number) => new Uint8Array([...PNG, salt]);

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string) => ({ product_name: f("present", name), quantity: f("present", "4"), unit: f("present", "cs"), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const CLEAN: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma Store"), delivery_date_or_instructions: f("missing"), rows: [row("Parle-G"), row("Maggi")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("present", "Deliver Monday"), rows: [row("Tata Salt")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

class FailingExtractor implements Extractor {
  provider = "test";
  model = null;
  demo = false;
  calls = 0;
  constructor(private failTimes: number, private output: ExtractionOutput = CLEAN) {}
  async extract() {
    this.calls++;
    if (this.calls <= this.failTimes) throw new ExtractionError("Service unavailable");
    return structuredClone(this.output);
  }
}

let dir: string;
const ACTOR = { userId: "test-user", orgId: "test-org" };
const make = (extractor: Extractor) =>
  new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor,
  }).forActor(ACTOR);

/** Destructive edits need a confirmed proposal (D-021): submit, confirm, return the new revision. */
async function confirmed(s: ReturnType<typeof make>, batchId: string, op: ReviewOp, rev: number): Promise<number> {
  const result = await s.submitEdit(batchId, op, rev);
  if (result.status !== "proposal_created") throw new Error("expected a proposal for a destructive edit");
  return (await s.confirmProposal(batchId, result.proposal.id)).view.batch.revision;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("upload", () => {
  it("rejects empty, unsupported (by content, not name) and oversized files", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    expect(await code(s.upload({ bytes: new Uint8Array(), originalName: "a.png" }))).toBe("EMPTY_FILE");
    expect(await code(s.upload({ bytes: new TextEncoder().encode("<html>"), originalName: "fake.png" }))).toBe("UNSUPPORTED_TYPE");
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(await code(s.upload({ bytes: big, originalName: "big.png" }))).toBe("FILE_TOO_LARGE");
  });

  it("PDFs share the 4 MB limit; the refusal explains how to make the file smaller (D-057)", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const pdf = (n: number) => {
      const b = new Uint8Array(n);
      b.set(new TextEncoder().encode("%PDF-1.4\n"));
      return b;
    };
    const refused = await s.upload({ bytes: pdf(MAX_IMAGE_BYTES + 1), originalName: "big.pdf" }).catch((e) => e);
    expect(refused).toMatchObject({ code: "FILE_TOO_LARGE", message: expect.stringMatching(/^This file is 4\.0 MB; the limit is 4 MB per document\. Scan it again at 150 dpi/) });
    expect((await s.upload({ bytes: pdf(MAX_IMAGE_BYTES), originalName: "ok.pdf" })).status).toBe("uploaded");
  });

  it("detects re-upload of the same document, but allows it after the first was cancelled", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const first = await s.upload({ bytes: png(1), originalName: "a.png" });
    expect(await code(s.upload({ bytes: png(1), originalName: "copy.png" }))).toBe("DUPLICATE_DOCUMENT");
    await s.cancel(first.id);
    expect(await code(s.upload({ bytes: png(1), originalName: "copy.png" }))).toBe("ok");
  });
});

describe("extraction failures", () => {
  it("records the failure, allows retry, and succeeds on the second attempt", async () => {
    const extractor = new FailingExtractor(1);
    const s = make(extractor);
    const { id } = await s.upload({ bytes: png(2), originalName: "a.png" });

    const failed = await s.runExtraction(id);
    expect(failed.status).toBe("extraction_failed");
    expect(failed.extraction?.error).toBe("Service unavailable");
    expect(failed.review).toBeNull();

    const retried = await s.runExtraction(id);
    expect(retried.status).toBe("in_review");
    expect(retried.review?.groups).toHaveLength(2);
  });

  it("lets the accountant switch to manual entry after a failure", async () => {
    const s = make(new FailingExtractor(99));
    const { id } = await s.upload({ bytes: png(3), originalName: "a.png" });
    await s.runExtraction(id);
    const manual = await s.startManualEntry(id);
    expect(manual.status).toBe("in_review");
    expect(manual.review).toEqual({ groups: [], rows: [], documentNotes: [] });
  });

  it("hides unexpected internal errors behind a generic message", async () => {
    const s = make({ provider: "x", model: null, demo: false, extract: async () => { throw new TypeError("secret stack detail"); } });
    const { id } = await s.upload({ bytes: png(4), originalName: "a.png" });
    const failed = await s.runExtraction(id);
    expect(failed.extraction?.error).not.toContain("secret");
  });

  it("does not resurrect a batch cancelled while extraction was running", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const extracting = new Promise<void>((r) => (entered = r)); // cancel only once extraction has really started
    const s = make({ provider: "x", model: null, demo: false, extract: async () => { entered(); await gate; return structuredClone(CLEAN); } });
    const { id } = await s.upload({ bytes: png(5), originalName: "a.png" });
    const running = s.runExtraction(id);
    await extracting;
    await s.cancel(id);
    release();
    expect((await running).status).toBe("cancelled");
  });
});

describe("review, confirmation and population", () => {
  it("blocks approval while issues remain, then populates one order per retailer", async () => {
    const s = make(new FixtureExtractor(DEMO_SAMPLE));
    const { id } = await s.upload({ bytes: png(6), originalName: "a.png" });
    await s.runExtraction(id);

    let view = await s.view(id);
    expect(view.proposed?.canConfirm).toBe(false);
    expect(await code(s.confirm(id, view.batch.revision))).toBe("BLOCKING_ISSUES");

    // Resolve: unclear Maggi quantity, Surf Excel missing unit, unassigned Dettol row.
    const rows = view.batch.review!.rows;
    const groups = view.batch.review!.groups;
    const byName = (n: string) => rows.find((r) => r.productName.value === n)!;
    let rev = view.batch.revision;
    rev = (await s.edit(id, { op: "set_row_field", rowId: byName("Maggi 70g").id, field: "quantity", status: "present", value: "12" }, rev)).revision;
    rev = (await s.edit(id, { op: "set_row_field", rowId: byName("Surf Excel 500g").id, field: "unit", status: "present", value: "box" }, rev)).revision;
    rev = await confirmed(s, id, { op: "move_row", rowId: byName("Dettol Soap 75g").id, toGroupId: groups[1].id }, rev);

    view = await s.view(id);
    expect(view.issues.filter((i) => i.severity === "blocking")).toEqual([]);
    expect(view.proposed?.message).toContain("Would you like me to proceed?");

    const done = await s.confirm(id, rev);
    expect(done.batch.status).toBe("populated");
    expect(done.orders).toHaveLength(2);
    const [sharma, gupta] = done.orders;
    expect(sharma.header.partyName).toBe("Sharma General Store");
    expect(sharma.lines.map((l) => l.itemName)).toEqual(["Parle-G 70g", "Maggi 70g"]);
    expect(gupta.lines.map((l) => l.itemName)).toEqual(["Tata Salt 1kg", "Surf Excel 500g", "Dettol Soap 75g"]);
    expect(sharma.lines[1]).toMatchObject({ qnty: 12, unit: "box", slipDiscountText: "1+1 free", provenance: { quantity: "manual", productName: "extracted" } });
    expect(gupta.legacyStatus).toBe("not_entered");
  });

  it("requires approval of the revision the accountant actually saw", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const { id } = await s.upload({ bytes: png(7), originalName: "a.png" });
    const b = await s.runExtraction(id);
    await s.edit(id, { op: "add_row", groupId: b.review!.groups[0].id }, b.revision);
    expect(await code(s.confirm(id, b.revision))).toBe("STALE_REVISION");
  });

  it("rejects edits based on an outdated revision", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const { id } = await s.upload({ bytes: png(8), originalName: "a.png" });
    const b = await s.runExtraction(id);
    const op = { op: "set_group_field" as const, groupId: b.review!.groups[0].id, field: "retailerName" as const, status: "present" as const, value: "X" };
    await s.edit(id, op, b.revision);
    expect(await code(s.edit(id, op, b.revision))).toBe("STALE_REVISION");
  });
});

/** Wraps real adapters so individual calls can be made to fail. */
class FlakyStorage implements DocumentStorage {
  failPut = false;
  failGet = false;
  constructor(private inner: DocumentStorage) {}
  put(key: string, bytes: Uint8Array) {
    return this.failPut ? Promise.reject(new Error("disk full")) : this.inner.put(key, bytes);
  }
  get(key: string) {
    return this.failGet ? Promise.reject(new Error("read error")) : this.inner.get(key);
  }
  delete(key: string) {
    return this.inner.delete(key);
  }
}

class FlakyRepo extends JsonFileRepository {
  failNextSaves = 0;
  saveBatch(...args: Parameters<BatchRepository["saveBatch"]>) {
    if (this.failNextSaves > 0) {
      this.failNextSaves--;
      return Promise.reject(new Error("database unavailable"));
    }
    return super.saveBatch(...args);
  }
}

describe("storage and database failures", () => {
  const setup = (extractor: Extractor = new FixtureExtractor(CLEAN)) => {
    const storage = new FlakyStorage(new LocalDocumentStorage(path.join(dir, "docs")));
    const repo = new FlakyRepo(path.join(dir, "db.json"));
    let clock = new Date("2026-10-18T10:00:00Z");
    const service = new BatchService({ storage, repo, extractor, now: () => clock }).forActor(ACTOR);
    return { storage, repo, service, advance: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
  };

  it("a failed storage write leaves no batch behind, so the same file can be uploaded again", async () => {
    const { storage, service } = setup();
    storage.failPut = true;
    await expect(service.upload({ bytes: png(20), originalName: "a.png" })).rejects.toThrow("disk full");
    expect(await service.list()).toHaveLength(0);
    storage.failPut = false;
    expect(await code(service.upload({ bytes: png(20), originalName: "a.png" }))).toBe("ok");
  });

  it("a failed document read during extraction becomes a retryable extraction failure", async () => {
    const { storage, service } = setup();
    const { id } = await service.upload({ bytes: png(21), originalName: "a.png" });
    storage.failGet = true;
    const failed = await service.runExtraction(id);
    expect(failed.status).toBe("extraction_failed");
    expect(failed.extraction?.error).not.toContain("read error");
    storage.failGet = false;
    expect((await service.runExtraction(id)).status).toBe("in_review");
  });

  it("an extraction stuck by a failed final save can be retried after it goes stale, not before", async () => {
    const { repo, service, advance } = setup();
    const { id } = await service.upload({ bytes: png(22), originalName: "a.png" });
    // Let the "start" save and the reading steps (D-109) succeed, then fail the completion save.
    const original = repo.saveBatch.bind(repo);
    repo.saveBatch = (...args: Parameters<BatchRepository["saveBatch"]>) => (args[0].status === "in_review" ? Promise.reject(new Error("database unavailable")) : original(...args));
    await expect(service.runExtraction(id)).rejects.toThrow("database unavailable");
    repo.saveBatch = original;

    let view = await service.view(id);
    expect(view.batch.status).toBe("extracting");
    expect(view.canRetryExtraction).toBe(false);
    expect(await code(service.runExtraction(id))).toBe("INVALID_STATE");

    advance(6 * 60 * 1000);
    view = await service.view(id);
    expect(view.canRetryExtraction).toBe(true);
    expect((await service.runExtraction(id)).status).toBe("in_review");
  });

  it("a failed save during approval creates no orders, and retrying approval creates exactly one set", async () => {
    const { repo, service } = setup();
    const { id } = await service.upload({ bytes: png(23), originalName: "a.png" });
    const b = await service.runExtraction(id);
    repo.failNextSaves = 1;
    await expect(service.confirm(id, b.revision)).rejects.toThrow("database unavailable");
    const after = await service.view(id);
    expect(after.batch.status).toBe("in_review");
    expect(after.orders).toHaveLength(0);
    const ok = await service.confirm(id, b.revision);
    expect(ok.orders).toHaveLength(2);
    expect((await service.confirm(id, b.revision)).orders.map((o) => o.id)).toEqual(ok.orders.map((o) => o.id));
  });
});

describe("traceability", () => {
  it("links every draft to its source document and keeps original AI readings of corrected fields", async () => {
    const s = make(new FixtureExtractor(DEMO_SAMPLE));
    const up = await s.upload({ bytes: png(12), originalName: "slip.png" });
    const b = await s.runExtraction(up.id);
    const rows = b.review!.rows;
    const maggi = rows.find((r) => r.productName.value === "Maggi 70g")!;
    const surf = rows.find((r) => r.productName.value === "Surf Excel 500g")!;
    const dettol = rows.find((r) => r.productName.value === "Dettol Soap 75g")!;
    let rev = b.revision;
    rev = (await s.edit(up.id, { op: "set_row_field", rowId: maggi.id, field: "quantity", status: "present", value: "12" }, rev)).revision;
    rev = (await s.edit(up.id, { op: "set_row_field", rowId: maggi.id, field: "quantity", status: "present", value: "13" }, rev)).revision;
    rev = (await s.edit(up.id, { op: "set_row_field", rowId: surf.id, field: "unit", status: "present", value: "box" }, rev)).revision;
    rev = await confirmed(s, up.id, { op: "move_row", rowId: dettol.id, toGroupId: b.review!.groups[1].id }, rev);

    const view = await s.confirm(up.id, rev);
    const sharma = view.orders[0];
    expect(sharma.source).toMatchObject({
      batchId: up.id,
      batchRevision: rev,
      documentName: "slip.png",
      documentSha256: up.document.sha256,
      extractionProvider: "fixture",
      demo: true,
      correctionCount: 4,
    });
    // The first AI reading survives repeated corrections.
    const maggiLine = sharma.lines.find((l) => l.itemName === "Maggi 70g")!;
    expect(maggiLine.qnty).toBe(13);
    expect(maggiLine.corrections.quantity).toEqual({ status: "unclear", value: null, raw: "1?" });
    expect(maggiLine.corrections.productName).toBeUndefined();

    const edits = view.batch.edits.filter((e) => e.kind === "correction");
    expect(edits).toHaveLength(4);
    expect(edits[0].change).toMatchObject({ targetId: maggi.id, field: "quantity", before: { status: "unclear", raw: "1?" }, after: { status: "present", value: "12" } });
    expect(view.metrics).toMatchObject({ corrections: 4, ordersCreated: 2 });
  });
});

describe("duplicate submissions", () => {
  it("returns the same orders when the same revision is approved twice", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const { id } = await s.upload({ bytes: png(9), originalName: "a.png" });
    const b = await s.runExtraction(id);
    const first = await s.confirm(id, b.revision);
    const second = await s.confirm(id, b.revision);
    expect(second.orders.map((o) => o.id)).toEqual(first.orders.map((o) => o.id));
    expect(first.orders).toHaveLength(2);
  });

  it("creates only one set of orders when approvals race", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const { id } = await s.upload({ bytes: png(10), originalName: "a.png" });
    const b = await s.runExtraction(id);
    const results = await Promise.all([s.confirm(id, b.revision), s.confirm(id, b.revision), s.confirm(id, b.revision)]);
    const ids = new Set(results.flatMap((r) => r.orders.map((o) => o.id)));
    expect(ids.size).toBe(2);
    expect((await s.view(id)).batch.population?.orderIds).toHaveLength(2);
  });

  it("locks the batch after population: no edits, no cancel, no re-approval of another revision", async () => {
    const s = make(new FixtureExtractor(CLEAN));
    const { id } = await s.upload({ bytes: png(11), originalName: "a.png" });
    const b = await s.runExtraction(id);
    await s.confirm(id, b.revision);
    expect(await code(s.edit(id, { op: "add_group" }, b.revision))).toBe("INVALID_STATE");
    expect(await code(s.cancel(id))).toBe("INVALID_STATE");
    expect(await code(s.confirm(id, b.revision + 5))).toBe("ALREADY_POPULATED");
  });
});
