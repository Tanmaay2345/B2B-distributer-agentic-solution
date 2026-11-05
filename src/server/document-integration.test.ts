import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { nextQuestion } from "@/domain/integration";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { Extractor } from "./ports";
import { BatchService, ServiceError } from "./service";

/** D-083: confident, uncertain and duplicate uploads, and the safeguards around them. Synthetic names only; no network. */
const PNG = (salt: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, salt]);
const f = (status: "present" | "missing" | "unclear", value: string | null = null, raw = value) => ({ status, value, raw });
const row = (name: string, qty = "4") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", "cs"), selling_rate: f("present", "50"), discount_or_scheme: f("missing") });
const slip = (name: ReturnType<typeof f>, rows = [row("Maggi")], unassigned: ReturnType<typeof row>[] = []): ExtractionOutput => ({
  is_sales_document: true,
  document_type: "order",
  retailer_groups: [{ retailer_name: name, delivery_date_or_instructions: f("missing"), rows }],
  unassigned_rows: unassigned,
  document_notes: [],
});

const ANITA = { userId: "anita", orgId: "org-a" };
const BHARAT = { userId: "bharat", orgId: "org-b" };
let dir: string;
let next: ExtractionOutput;
let core: BatchService;
let extract: ReturnType<typeof vi.fn>;
let salt = 0;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "integration-"));
  extract = vi.fn(async () => structuredClone(next));
  const extractor: Extractor = { provider: "spy", model: null, demo: true, extract: extract as Extractor["extract"] };
  core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Upload → read, as the upload route does. */
async function read(output: ExtractionOutput, actor = ANITA) {
  next = output;
  const s = core.forActor(actor);
  const batch = await s.upload({ bytes: PNG(++salt), originalName: `slip-${salt}.png` });
  await (await s.startReading(batch.id, { allowPaid: true })).finish();
  return s.view(batch.id);
}
const approved = async (output: ExtractionOutput) => {
  const v = await read(output);
  await core.forActor(ANITA).confirm(v.batch.id, v.batch.revision);
};

describe("confident: the document goes to its retailer by itself", () => {
  it("a known retailer: rows populated, compared, and nothing approved", async () => {
    await approved(slip(f("present", "Raju General Store"), [row("Maggi", "4"), row("Salt", "2")]));
    const v = await read(slip(f("present", "RAJU GENERAL STORE"), [row("Maggi", "6"), row("Tea", "1")]));
    const u = v.batch.review!.understanding!;
    expect(v.batch.status).toBe("in_review");
    expect(v.orders).toEqual([]);
    expect(u.placements[0].decision).toBe("known");
    expect(Object.values(u.comparisons).map((c) => c.kind)).toEqual(["differs", "new"]);
    expect(nextQuestion(v.batch.review)).toBeNull();
    expect(v.proposed!.canConfirm).toBe(true); // ready, and still waiting for the person
  });

  it("does not touch the earlier document or its draft order", async () => {
    await approved(slip(f("present", "Raju General Store"), [row("Maggi", "4")]));
    const s = core.forActor(ANITA);
    const before = (await s.orders()).orders;
    const earlierId = before[0].batchId;
    const earlier = JSON.stringify((await s.view(earlierId)).batch);
    await read(slip(f("present", "Raju General Store"), [row("Maggi", "9")]));
    expect((await s.orders()).orders).toEqual(before);
    expect(JSON.stringify((await s.view(earlierId)).batch)).toBe(earlier);
  });

  it("keeps the original document and the audit trail of what was understood", async () => {
    const v = await read(slip(f("present", "New Bharat Kirana")));
    const s = core.forActor(ANITA);
    expect((await s.document(v.batch.id)).bytes.length).toBeGreaterThan(0);
    expect((await s.extraction(v.batch.id))!.output.document_type).toBe("order");
    const event = (await s.audit(v.batch.id)).find((e) => e.action === "document_understood")!;
    expect(event.after).toMatchObject({ documentType: "order", retailers: [{ read: "New Bharat Kirana", decision: "new" }], lines: { total: 1, new: 1 } });
  });

  it("never sees another organisation's retailers", async () => {
    await read(slip(f("present", "Raju General Store")), BHARAT);
    const v = await read(slip(f("present", "Raju Store")));
    expect(v.batch.review!.understanding!.placements[0].decision).toBe("new");
  });
});

describe("uncertain: a person decides, and approval waits", () => {
  const similar = async () => {
    await read(slip(f("present", "Raju General Store"), [row("Salt")]));
    return read(slip(f("present", "Raju Store")));
  };

  it("a similar name is refused approval until answered, on the server", async () => {
    const v = await similar();
    expect(v.proposed!.canConfirm).toBe(false);
    await expect(core.forActor(ANITA).confirm(v.batch.id, v.batch.revision)).rejects.toMatchObject({ code: "BLOCKING_ISSUES" });
    expect((await core.forActor(ANITA).retailers()).map((r) => r.name)).toEqual(["Raju General Store"]);
  });

  it("choosing the known store renames that section, compares it, and is audited", async () => {
    const v = await similar();
    const answered = await core.forActor(ANITA).answerPlacement(v.batch.id, { target: v.batch.review!.groups[0].id, choice: { kind: "known", name: "Raju General Store" }, expectedRevision: v.batch.revision });
    const g = answered.batch.review!.groups[0];
    expect(g.retailerName).toMatchObject({ value: "Raju General Store", source: "manual", original: { value: "Raju Store" } });
    expect(answered.proposed!.canConfirm).toBe(true);
    expect(Object.values(answered.batch.review!.understanding!.comparisons)).toEqual([{ kind: "new" }]);
    expect((await core.forActor(ANITA).audit(v.batch.id)).map((e) => e.action)).toEqual(expect.arrayContaining(["set_group_field", "retailer_question_answered"]));
    expect(answered.orders).toEqual([]);
  });

  it("'a different store' keeps the name as read", async () => {
    const v = await similar();
    const answered = await core.forActor(ANITA).answerPlacement(v.batch.id, { target: v.batch.review!.groups[0].id, choice: { kind: "new" }, expectedRevision: v.batch.revision });
    expect(answered.batch.review!.groups[0].retailerName.value).toBe("Raju Store");
    expect(nextQuestion(answered.batch.review)).toBeNull();
    expect((await core.forActor(ANITA).retailers()).map((r) => r.name).sort()).toEqual(["Raju General Store", "Raju Store"]);
  });

  it("answering twice changes nothing, and a stale answer is refused", async () => {
    const v = await similar();
    const s = core.forActor(ANITA);
    const input = { target: v.batch.review!.groups[0].id, choice: { kind: "known", name: "Raju General Store" } as const, expectedRevision: v.batch.revision };
    const first = await s.answerPlacement(v.batch.id, input);
    const second = await s.answerPlacement(v.batch.id, input);
    expect(second.batch.revision).toBe(first.batch.revision);

    const w = await read(slip(f("present", "Raju Stores")));
    await expect(s.answerPlacement(w.batch.id, { ...input, target: w.batch.review!.groups[0].id, expectedRevision: 0 })).rejects.toMatchObject({ code: "STALE_REVISION" });
  });

  it("only a store offered can be chosen", async () => {
    const v = await similar();
    await expect(core.forActor(ANITA).answerPlacement(v.batch.id, { target: v.batch.review!.groups[0].id, choice: { kind: "known", name: "Someone Else" }, expectedRevision: v.batch.revision })).rejects.toBeInstanceOf(ServiceError);
  });

  it("undoing the answer asks again", async () => {
    const v = await similar();
    const s = core.forActor(ANITA);
    await s.answerPlacement(v.batch.id, { target: v.batch.review!.groups[0].id, choice: { kind: "known", name: "Raju General Store" }, expectedRevision: v.batch.revision });
    const event = (await s.audit(v.batch.id)).find((e) => e.action === "set_group_field")!;
    const undo = await s.proposeRevert(v.batch.id, event.id);
    if (undo.status !== "proposal_created") throw new Error("expected a proposal");
    const after = await s.confirmProposal(v.batch.id, undo.proposal.id);
    expect(nextQuestion(after.view.batch.review)).not.toBeNull();
    expect(after.view.proposed!.canConfirm).toBe(false);
  });

  it("an unclear name needs a name, and a typed one is accepted", async () => {
    const v = await read(slip(f("unclear", null, "Ra?u")));
    const s = core.forActor(ANITA);
    const target = v.batch.review!.groups[0].id;
    await expect(s.answerPlacement(v.batch.id, { target, choice: { kind: "new" }, expectedRevision: v.batch.revision })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const answered = await s.answerPlacement(v.batch.id, { target, choice: { kind: "new", name: "Raju Corner" }, expectedRevision: v.batch.revision });
    expect(answered.batch.review!.groups[0].retailerName).toMatchObject({ status: "present", value: "Raju Corner", raw: "Raju Corner" });
    expect(answered.proposed!.canConfirm).toBe(true);
  });

  it("lines tied to no retailer stay unassigned until answered, then all move together", async () => {
    const v = await read(slip(f("present", "Gupta Kirana"), [row("Maggi")], [row("Salt"), row("Tea")]));
    expect(v.proposed!.canConfirm).toBe(false);
    const groupId = v.batch.review!.groups[0].id;
    const answered = await core.forActor(ANITA).answerPlacement(v.batch.id, { target: null, choice: { kind: "document", groupId }, expectedRevision: v.batch.revision });
    expect(answered.batch.review!.rows.every((r) => r.groupId === groupId)).toBe(true);
    expect(answered.proposed!.canConfirm).toBe(true);
  });

  it("lines can go to a store on record that is not on this document", async () => {
    await read(slip(f("present", "Annapurna Stores"), [row("Salt")]));
    const v = await read(slip(f("present", "Gupta Kirana"), [row("Maggi")], [row("Salt")]));
    const answered = await core.forActor(ANITA).answerPlacement(v.batch.id, { target: null, choice: { kind: "known", name: "Annapurna Stores" }, expectedRevision: v.batch.revision });
    const added = answered.batch.review!.groups.find((g) => g.retailerName.value === "Annapurna Stores")!;
    expect(answered.batch.review!.rows.find((r) => r.productName.value === "Salt")!.groupId).toBe(added.id);
    expect(Object.values(answered.batch.review!.understanding!.comparisons).map((c) => c.kind)).toContain("same");
  });

  it("a missing or unclear value stays blocking; nothing is filled in", async () => {
    const r = { ...row("Maggi"), quantity: f("unclear", null, "1?") };
    const v = await read(slip(f("present", "Gupta Kirana"), [r]));
    expect(v.batch.review!.rows[0].quantity).toMatchObject({ status: "unclear", value: null, raw: "1?" });
    expect(v.issues.some((i) => i.code === "QUANTITY_UNCLEAR" && i.severity === "blocking")).toBe(true);
    expect(v.proposed!.canConfirm).toBe(false);
  });

  it("a person's edit drops the comparison it no longer matches", async () => {
    const v = await read(slip(f("present", "Gupta Kirana")));
    const rowId = v.batch.review!.rows[0].id;
    const b = await core.forActor(ANITA).edit(v.batch.id, { op: "set_row_field", rowId, field: "quantity", status: "present", value: "8" }, v.batch.revision);
    expect(b.review!.understanding!.comparisons[rowId]).toBeUndefined();
  });
});

describe("duplicates", () => {
  it("the same file is refused before anything is read or stored twice", async () => {
    next = slip(f("present", "Gupta Kirana"));
    const s = core.forActor(ANITA);
    const first = await s.upload({ bytes: PNG(200), originalName: "a.png" });
    await expect(s.upload({ bytes: PNG(200), originalName: "b.png" })).rejects.toMatchObject({ code: "DUPLICATE_DOCUMENT", details: { batchId: first.id } });
    expect((await s.list()).length).toBe(1);
    expect(extract).not.toHaveBeenCalled();
  });

  it("a document already claimed is not read a second time", async () => {
    next = slip(f("present", "Gupta Kirana"));
    const s = core.forActor(ANITA);
    const batch = await s.upload({ bytes: PNG(201), originalName: "a.png" });
    const started = await s.startReading(batch.id, { allowPaid: true });
    await expect(s.startReading(batch.id, { allowPaid: true })).rejects.toMatchObject({ code: "INVALID_STATE" });
    await started.finish();
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("a new photo of the same paper is warned about, and stays a separate document", async () => {
    const one = await read(slip(f("present", "Gupta Kirana")));
    const two = await read(slip(f("present", "Gupta Kirana")));
    expect(two.batch.review!.understanding!.duplicateOf).toEqual({ batchId: one.batch.id, documentName: one.batch.document.originalName });
    expect(two.issues.find((i) => i.code === "POSSIBLE_DUPLICATE_DOCUMENT")?.severity).toBe("warning");
    expect((await core.forActor(ANITA).view(one.batch.id)).batch.review!.rows).toHaveLength(1);
  });
});

describe("reading failures", () => {
  it("a document that is not a sales record ends failed, with nothing placed", async () => {
    const v = await read({ is_sales_document: false, retailer_groups: [], unassigned_rows: [], document_notes: [] });
    expect(v.batch.status).toBe("extraction_failed");
    expect(v.batch.review).toBeNull();
  });
});
