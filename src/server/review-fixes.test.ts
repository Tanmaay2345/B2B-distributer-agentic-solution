import { mkdtemp, readdir, rm } from "node:fs/promises";
import { textAsWav } from "@/lib/wav";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import { assertBodySize } from "./http";
import { BatchService, RETENTION_MS, ServiceError } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";

/**
 * Regression tests for the code-review findings P-015 … P-021 (DESIGN.md §H).
 * Offline: synthetic data, mock speech, rule interpreter.
 */

const f = (status: "present" | "missing" | "unclear", value: string | null = null, raw: string | null = value) => ({ status, value, raw });
const row = (name: string, qty: ReturnType<typeof f>) => ({ product_name: f("present", name), quantity: qty, unit: f("present", "pkt"), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const slip = (saltQty = "20"): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Tata Salt 1kg", f("present", saltQty)), row("Maggi 70g", f("unclear", null, "1?"))] },
    { retailer_name: f("present", "Raju Store"), delivery_date_or_instructions: f("missing"), rows: [row("Lux Soap", f("present", "4"))] },
  ],
  unassigned_rows: [],
  document_notes: [],
});
const A = { userId: "u1", orgId: "org-a" };
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const wav = textAsWav;

/** Repository whose proposal-carrying batch writes can be paused, to force race interleavings. */
class GatedRepo extends JsonFileRepository {
  gate: Promise<void> | null = null;
  async saveBatch(...args: Parameters<JsonFileRepository["saveBatch"]>) {
    if (args[2]?.proposal && this.gate) await this.gate;
    return super.saveBatch(...args);
  }
}

let dir: string;
let clock: Date;
let repo: GatedRepo;
let speech: MockSpeechToText;

function service(extraction = slip(), rateLimitPerMinute?: number) {
  repo = new GatedRepo(path.join(dir, "db.json"));
  speech = new MockSpeechToText({}, { echo: true });
  return new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo,
    extractor: new FixtureExtractor(extraction),
    speech,
    interpreter: new RuleBasedInterpreter(),
    rateLimitPerMinute,
    now: () => clock,
  }).forActor(A);
}

async function ready(s = service(), n = 1) {
  const up = await s.upload({ bytes: PNG(n), originalName: `x${n}.png` });
  const b = await s.runExtraction(up.id);
  const rowId = (name: string) => b.review!.rows.find((r) => r.productName.value === name)!.id;
  return { s, b, rowId };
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

const qty = async (s: ReturnType<typeof service>, batchId: string, name: string) =>
  (await s.view(batchId)).batch.review!.rows.find((r) => r.productName.value === name)?.quantity;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-fixes-"));
  clock = new Date("2026-10-19T09:00:00Z");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("P-015: reject and confirm are mutually exclusive", () => {
  it("a rejection that lands while a confirmation is in flight wins; nothing is applied", async () => {
    const { s, b } = await ready();
    const o = await s.previewAction(b.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" });
    if (o.status !== "proposal_created") throw new Error("no proposal");
    let release!: () => void;
    repo.gate = new Promise((r) => (release = r));
    const confirming = s.confirmProposal(b.id, o.proposal.id).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    const rejected = await s.rejectProposal(b.id, o.proposal.id);
    release();
    const confirmResult = await confirming;
    expect(rejected.status).toBe("rejected");
    expect(confirmResult).toBeInstanceOf(ServiceError);
    expect(confirmResult.code).toBe("PROPOSAL_CLOSED");
    expect((await qty(s, b.id, "Tata Salt 1kg"))!.value).toBe(20);
    expect((await repo.getProposal(o.proposal.id))!.status).toBe("rejected");
  });

  it("a rejection after a confirmation is refused, and reports the real outcome", async () => {
    const { s, b } = await ready();
    const o = await s.previewAction(b.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" });
    if (o.status !== "proposal_created") throw new Error("no proposal");
    await s.confirmProposal(b.id, o.proposal.id);
    expect(await code(s.rejectProposal(b.id, o.proposal.id))).toBe("PROPOSAL_CLOSED");
    expect((await qty(s, b.id, "Tata Salt 1kg"))!.value).toBe(21);
  });
});

describe("P-016: one set of rules for every change path", () => {
  it.each([
    ["quantity above the maximum", "quantity", "99999999"],
    ["zero quantity", "quantity", "0"],
    ["rate above the maximum", "rate", "100000000"],
  ])("direct manual edits reject %s", async (_l, field, value) => {
    const { s, b, rowId } = await ready();
    expect(await code(s.edit(b.id, { op: "set_row_field", rowId: rowId("Tata Salt 1kg"), field: field as "quantity", status: "present", value }, b.revision))).toBe("INVALID_EDIT");
    expect((await s.view(b.id)).batch.revision).toBe(b.revision);
  });

  it("an extracted out-of-range quantity blocks approval", async () => {
    const { s, b } = await ready(service(slip("999999")));
    const v = await s.view(b.id);
    expect(v.issues.find((i) => i.code === "QUANTITY_TOO_LARGE")?.severity).toBe("blocking");
  });

  it.each([
    ["delete a line", (r: (n: string) => string) => ({ op: "delete_row" as const, rowId: r("Lux Soap") })],
    ["move a line", (r: (n: string) => string) => ({ op: "move_row" as const, rowId: r("Lux Soap"), toGroupId: null })],
  ])("manual edits that %s need a server-side confirmation", async (_l, makeOp) => {
    const { s, b, rowId } = await ready();
    const op = makeOp(rowId);
    expect(await code(s.edit(b.id, op, b.revision))).toBe("CONFIRMATION_REQUIRED");
    const submitted = await s.submitEdit(b.id, op, b.revision);
    expect(submitted.status).toBe("proposal_created");
    if (submitted.status !== "proposal_created") return;
    expect(submitted.proposal).toMatchObject({ via: "manual", requiresConfirmation: true, action: { action: "manual_op" } });
    expect((await s.view(b.id)).batch.revision).toBe(b.revision); // nothing applied yet
    await s.confirmProposal(b.id, submitted.proposal.id);
    expect((await s.view(b.id)).batch.revision).toBe(b.revision + 1);
  });

  it("removing a retailer also needs confirmation, and a rejected removal changes nothing", async () => {
    const { s, b } = await ready();
    const raju = b.review!.groups.find((g) => g.retailerName.value === "Raju Store")!;
    const submitted = await s.submitEdit(b.id, { op: "delete_group", groupId: raju.id }, b.revision);
    if (submitted.status !== "proposal_created") throw new Error("expected proposal");
    await s.rejectProposal(b.id, submitted.proposal.id);
    const v = await s.view(b.id);
    expect(v.batch.review!.groups.map((g) => g.retailerName.value)).toContain("Raju Store");
    expect((await s.audit(b.id)).map((e) => e.action)).toEqual(expect.arrayContaining(["proposal_created", "proposal_rejected"]));
  });
});

describe("P-017: identical uploads cannot race into two documents", () => {
  it("exactly one of two simultaneous identical uploads succeeds and no orphan file is left", async () => {
    const s = service();
    const results = await Promise.allSettled([s.upload({ bytes: PNG(7), originalName: "a.png" }), s.upload({ bytes: PNG(7), originalName: "b.png" })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason.code).toBe("DUPLICATE_DOCUMENT");
    expect(await s.list()).toHaveLength(1);
    expect(await readdir(path.join(dir, "docs"))).toHaveLength(1);
  });
});

describe("P-018: idempotency keys are bound to their payload", () => {
  it("replays an identical retry once, and refuses the same key for a different edit", async () => {
    const { s, b, rowId } = await ready();
    const first = { op: "set_row_field" as const, rowId: rowId("Tata Salt 1kg"), field: "quantity" as const, status: "present" as const, value: "25" };
    await s.submitEdit(b.id, first, b.revision, "key-00000001");
    const replay = await s.submitEdit(b.id, first, b.revision, "key-00000001");
    expect(replay).toMatchObject({ status: "applied", replayed: true });
    const other = { op: "set_row_field" as const, rowId: rowId("Lux Soap"), field: "quantity" as const, status: "present" as const, value: "9" };
    expect(await code(s.submitEdit(b.id, other, b.revision + 1, "key-00000001"))).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await qty(s, b.id, "Lux Soap"))!.value).toBe(4);
    expect((await s.audit(b.id)).filter((e) => e.requestId === "key-00000001")).toHaveLength(1);
  });

  it("returns the same proposal for a retried destructive edit and refuses a different one", async () => {
    const { s, b, rowId } = await ready();
    const del = { op: "delete_row" as const, rowId: rowId("Lux Soap") };
    const one = await s.submitEdit(b.id, del, b.revision, "key-00000002");
    const two = await s.submitEdit(b.id, del, b.revision, "key-00000002");
    if (one.status !== "proposal_created" || two.status !== "proposal_created") throw new Error("expected proposals");
    expect(two.proposal.id).toBe(one.proposal.id);
    expect(await code(s.submitEdit(b.id, { op: "delete_row", rowId: rowId("Tata Salt 1kg") }, b.revision, "key-00000002"))).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("refuses a transcription requestId reused for a different recording", async () => {
    const s = service();
    await s.transcribe({ audio: wav("set the maggi quantity to 5"), requestId: "rec-00000001" });
    expect(await code(s.transcribe({ audio: wav("remove lux soap"), requestId: "rec-00000001" }))).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(speech.calls).toBe(1);
  });
});

describe("P-019: rollback restores the exact previous state", () => {
  it("restores an unclear value with its original reading and extracted source", async () => {
    const { s, b, rowId } = await ready();
    await s.edit(b.id, { op: "set_row_field", rowId: rowId("Maggi 70g"), field: "quantity", status: "present", value: "12" }, b.revision);
    const ev = (await s.audit(b.id)).find((e) => e.action === "set_row_field")!;
    const p = await s.proposeRevert(b.id, ev.id);
    if (p.status !== "proposal_created") throw new Error("no proposal");
    const done = await s.confirmProposal(b.id, p.proposal.id);
    const restored = done.view.batch.review!.rows.find((r) => r.id === rowId("Maggi 70g"))!.quantity;
    expect(restored).toMatchObject({ status: "unclear", value: null, raw: "1?", source: "extracted" });
    expect(done.view.issues.find((i) => i.rowId === rowId("Maggi 70g"))!.message).toMatch(/read as "1\?"/);
  });

  it("does not overwrite a newer change made after the revert was proposed", async () => {
    const { s, b, rowId } = await ready();
    await s.edit(b.id, { op: "set_row_field", rowId: rowId("Tata Salt 1kg"), field: "quantity", status: "present", value: "25" }, b.revision);
    const ev = (await s.audit(b.id)).find((e) => e.action === "set_row_field")!;
    const p = await s.proposeRevert(b.id, ev.id);
    if (p.status !== "proposal_created") throw new Error("no proposal");
    await s.edit(b.id, { op: "set_row_field", rowId: rowId("Tata Salt 1kg"), field: "quantity", status: "present", value: "30" }, b.revision + 1);
    expect(await code(s.confirmProposal(b.id, p.proposal.id))).toBe("STALE_PROPOSAL");
    expect((await qty(s, b.id, "Tata Salt 1kg"))!.value).toBe(30);
  });
});

describe("P-020: complete audit trail", () => {
  it("records structural changes with a target, so an order's audit shows a line moved into it", async () => {
    const { s, b } = await ready();
    const o = await s.interpretCommand(b.id, { text: "move Lux Soap from Raju Store to Gupta Kirana" });
    if (o.status !== "proposal_created") throw new Error("no proposal");
    await s.confirmProposal(b.id, o.proposal.id);
    let v = await s.view(b.id);
    const raju = v.batch.review!.groups.find((g) => g.retailerName.value === "Raju Store")!;
    const rm = await s.submitEdit(b.id, { op: "delete_group", groupId: raju.id }, v.batch.revision);
    if (rm.status !== "proposal_created") throw new Error("expected proposal");
    await s.confirmProposal(b.id, rm.proposal.id);
    v = await s.view(b.id);
    const maggi = v.batch.review!.rows.find((r) => r.productName.value === "Maggi 70g")!;
    await s.edit(b.id, { op: "set_row_field", rowId: maggi.id, field: "quantity", status: "present", value: "3" }, v.batch.revision);
    v = await s.view(b.id);
    const done = await s.confirm(b.id, v.batch.revision);
    const { audit } = await s.order(done.orders[0].id);
    const move = audit.find((e) => e.action === "move_row")!;
    expect(move).toMatchObject({ actor: { via: "text_command" }, target: { kind: "row" }, before: { retailer: "Raju Store" }, after: { retailer: "Gupta Kirana" } });
    const groupRemoval = (await s.audit(b.id)).find((e) => e.action === "delete_group")!;
    expect(groupRemoval.target).toMatchObject({ kind: "group", id: raju.id });
  });

  it("audits proposal expiry and supersession", async () => {
    const { s, b, rowId } = await ready();
    const mk = () => s.previewAction(b.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" });
    const expiring = await mk();
    const stale = await mk();
    if (expiring.status !== "proposal_created" || stale.status !== "proposal_created") throw new Error("no proposal");
    clock = new Date(clock.getTime() + 16 * 60 * 1000);
    await code(s.confirmProposal(b.id, expiring.proposal.id));
    clock = new Date(clock.getTime() - 16 * 60 * 1000);
    await s.edit(b.id, { op: "set_row_field", rowId: rowId("Lux Soap"), field: "quantity", status: "present", value: "5" }, b.revision);
    await code(s.confirmProposal(b.id, stale.proposal.id));
    const actions = (await s.audit(b.id)).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["proposal_expired", "proposal_superseded"]));
  });
});

describe("P-021: cost and resource guards", () => {
  it("shares one provider call between concurrent retries of the same transcription", async () => {
    const s = service();
    const [a, b] = await Promise.all([
      s.transcribe({ audio: wav("set the maggi quantity to 5"), requestId: "rec-00000002" }),
      s.transcribe({ audio: wav("set the maggi quantity to 5"), requestId: "rec-00000002" }),
    ]);
    expect(a.id).toBe(b.id);
    expect(speech.calls).toBe(1);
  });

  it("rate-limits command interpretation and voice per user, then recovers", async () => {
    const { s, b } = await ready(service(slip(), 3));
    for (let i = 0; i < 3; i++) await s.interpretCommand(b.id, { text: "set the maggi quantity to 5" });
    expect(await code(s.interpretCommand(b.id, { text: "set the maggi quantity to 5" }))).toBe("RATE_LIMITED");
    clock = new Date(clock.getTime() + 61_000);
    expect(await code(s.interpretCommand(b.id, { text: "set the maggi quantity to 5" }))).toBe("ok");
    for (let i = 0; i < 3; i++) await s.transcribe({ audio: wav(`x${i}`) });
    expect(await code(s.transcribe({ audio: wav("x9") }))).toBe("RATE_LIMITED");
  });

  it("deletes proposals and transcriptions past the retention period", async () => {
    const s = service();
    const t = await s.transcribe({ audio: wav("old") });
    clock = new Date(clock.getTime() + RETENTION_MS + 2 * 60 * 60 * 1000);
    await s.transcribe({ audio: wav("new") }); // triggers housekeeping
    expect(await repo.getTranscription(t.id)).toBeNull();
  });

  it("refuses oversized uploads from the Content-Length header before reading the body", () => {
    const req = (n: number) => new Request("http://x/api", { method: "POST", headers: { "content-length": String(n) } });
    expect(() => assertBodySize(req(30 * 1024 * 1024), 20 * 1024 * 1024)).toThrow(ServiceError);
    expect(() => assertBodySize(req(1024), 20 * 1024 * 1024)).not.toThrow();
    // Uploads (D-057): a 5 MB request is refused before it is read, with the clear message.
    expect(() => assertBodySize(req(5 * 1024 * 1024), 4 * 1024 * 1024, "This file is larger than 4 MB")).toThrow(/larger than 4 MB/);
    expect(() => assertBodySize(req(4 * 1024 * 1024 + 2000), 4 * 1024 * 1024)).not.toThrow(); // file at the limit + multipart framing
  });

  it("the dev mock speech provider echoes the sentence carried in a test WAV", async () => {
    const m = new MockSpeechToText({}, { echo: true });
    expect((await m.transcribe({ audio: wav("set the maggi quantity to 5"), mimeType: "audio/wav", language: "en-IN", requestId: "r" })).transcript).toBe("set the maggi quantity to 5");
  });
});

describe("P-026: repeated Cancel upload is an idempotent success", () => {
  const snapshot = async (s: ReturnType<typeof service>, id: string) => {
    const v = await s.view(id);
    const audit = await s.audit(id);
    return { batch: v.batch, cancelEvents: audit.filter((e) => e.action === "cancelled").length, auditCount: audit.length };
  };

  it("succeeds again without changing data or writing a second audit event", async () => {
    const { s, b } = await ready();
    const first = await s.cancelUpload(b.id);
    expect(first.alreadyCancelled).toBe(false);
    expect(first.batch.status).toBe("cancelled");
    const after1 = await snapshot(s, b.id);

    clock = new Date(clock.getTime() + 60_000); // a later retry must not touch timestamps either
    const second = await s.cancelUpload(b.id);
    expect(second.alreadyCancelled).toBe(true);
    expect(second.batch.status).toBe("cancelled");
    const after2 = await snapshot(s, b.id);
    expect(after2).toEqual(after1); // identical batch (incl. updatedAt, revision, review) and audit
    expect(after2.cancelEvents).toBe(1);
  });

  it("concurrent cancels both succeed and record exactly one cancellation", async () => {
    const { s, b } = await ready();
    const results = await Promise.all([s.cancelUpload(b.id), s.cancelUpload(b.id), s.cancelUpload(b.id)]);
    expect(results.every((r) => r.batch.status === "cancelled")).toBe(true);
    expect(results.filter((r) => !r.alreadyCancelled)).toHaveLength(1);
    expect((await snapshot(s, b.id)).cancelEvents).toBe(1);
  });

  it("still refuses to cancel an upload whose drafts were already created", async () => {
    const { s, b, rowId } = await ready();
    // Resolve the unclear quantity so approval is possible, then approve.
    const edited = await s.edit(b.id, { op: "set_row_field", rowId: rowId("Maggi 70g"), field: "quantity", status: "present", value: "3" }, b.revision);
    await s.confirm(b.id, edited.revision);
    expect(await code(s.cancelUpload(b.id))).toBe("INVALID_STATE");
  });

  it("does not leak or cancel another organisation's upload", async () => {
    const { b } = await ready();
    const other = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo,
      extractor: new FixtureExtractor(slip()),
    }).forActor({ userId: "x", orgId: "org-b" });
    expect(await code(other.cancelUpload(b.id))).toBe("NOT_FOUND");
  });
});
