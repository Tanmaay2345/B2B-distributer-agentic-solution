import { mkdtemp, rm } from "node:fs/promises";
import { textAsWav } from "@/lib/wav";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { FixtureExtractor } from "./extractors/fixture";
import { ExtractionError, type Extractor } from "./ports";
import { BatchService, ServiceError, type ActionOutcome } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";
import { SpeechError } from "./voice/ports";

/**
 * Backend-first workflow tests (DESIGN.md §E.12): shared action layer, voice
 * pipeline with mock providers, authorization, idempotency, audit and rollback.
 * Synthetic data only; no network.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "6"), row("Maggi 70g", "10", "box")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "3"), row("Saffola Oil 1L", "2"), row("Tata Salt 1kg", "20")] },
    { retailer_name: f("present", "Sharma Traders"), delivery_date_or_instructions: f("missing"), rows: [row("Lux Soap 100g", "4", "box")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

const A = { userId: "anita", orgId: "org-a" };
const B = { userId: "bharat", orgId: "org-b" };
const wav = textAsWav;
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

let dir: string;
let clock: Date;
let speech: MockSpeechToText;

function setup(extractor: Extractor = new FixtureExtractor(SLIP), script: Record<string, string | SpeechError> = {}) {
  speech = new MockSpeechToText(script);
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor,
    speech,
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
  return { core, a: core.forActor(A), b: core.forActor(B) };
}

async function reviewed(s: ReturnType<typeof setup>["a"], n = 1) {
  const up = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  return s.runExtraction(up.id);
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

const row$ = (b: { review: { rows: { productName: { value: string | null }; groupId: string | null }[]; groups: { id: string; retailerName: { value: string | null } }[] } | null }, product: string, retailer: string) => {
  const g = b.review!.groups.find((x) => x.retailerName.value === retailer)!;
  return b.review!.rows.find((r) => r.productName.value === product && r.groupId === g.id)! as unknown as { id: string; quantity: { value: number | null; source: string } };
};

const proposalOf = (o: ActionOutcome) => {
  if (o.status !== "proposal_created") throw new Error(`expected proposal, got ${o.status}: ${JSON.stringify(o)}`);
  return o.proposal;
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-backend-"));
  clock = new Date("2026-10-19T09:00:00Z");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("valid voice command → proposal → confirmation → change", () => {
  it("a saved proposal names the line that really exists, and a move names both retailers (D-093)", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const added = proposalOf(await a.previewAction(batch.id, { action: "add_order_line", retailer: "Gupta Kirana", product_name: "New Soap", quantity: "3", unit: "cs" }));
    const applied = await a.confirmProposal(batch.id, added.id, { confirmedValue: added.valueCheck?.value });
    const line = row$(applied.view.batch, "New Soap", "Gupta Kirana");
    expect(applied.proposal.preview.changes[0].target.id).toBe(line.id);
    expect((await a.confirmProposal(batch.id, added.id)).proposal.preview.changes[0].target.id).toBe(line.id);

    const groups = applied.view.batch.review!.groups;
    const moved = proposalOf(await a.previewAction(batch.id, { action: "move_order_line", retailer: "Gupta Kirana", product: "New Soap", to_retailer: "Sharma General Store" }));
    expect(moved.preview.changes[0].moved).toEqual({ fromGroupId: groups.find((g) => g.retailerName.value === "Gupta Kirana")!.id, toGroupId: groups.find((g) => g.retailerName.value === "Sharma General Store")!.id });
  });

  it("turns the spoken example into the expected structured action and changes nothing until confirmed", async () => {
    const { a } = setup(new FixtureExtractor(SLIP), { "*": "Change the cooking oil quantity for Sharma General Store to 12." });
    const batch = await reviewed(a);
    const t = await a.transcribe({ audio: wav("clip-1") });
    expect(t.transcript).toMatch(/cooking oil/);

    const outcome = await a.interpretCommand(batch.id, { transcriptionId: t.id });
    const p = proposalOf(outcome);
    expect(p.action).toEqual({ action: "update_order_line", retailer: "Sharma General Store", product: "cooking oil", field: "quantity", new_value: "12", new_status: "present" });
    expect(p.via).toBe("voice");
    expect(p.requiresConfirmation).toBe(true);
    expect(p.reasons.join(" ")).toMatch(/matched to product "Fortune Oil 1L"/);
    expect(p.preview.changes[0]).toMatchObject({ before: { value: "6" }, after: { value: "12" } });

    // Nothing changed yet.
    const before = (await a.view(batch.id)).batch;
    expect(before.revision).toBe(batch.revision);
    expect(row$(before, "Fortune Oil 1L", "Sharma General Store").quantity.value).toBe(6);

    const decided = await a.confirmProposal(batch.id, p.id, { confirmedValue: p.valueCheck!.value });
    expect(decided.status).toBe("applied");
    const after = decided.view.batch;
    expect(row$(after, "Fortune Oil 1L", "Sharma General Store").quantity.value).toBe(12);
    // The other retailer's oil line is untouched.
    expect(row$(after, "Fortune Oil 1L", "Gupta Kirana").quantity.value).toBe(3);

    const audit = await a.audit(batch.id);
    const change = audit.find((e) => e.proposalId === p.id && e.action === "set_row_field")!;
    expect(audit.filter((e) => e.proposalId === p.id).map((e) => e.action)).toEqual(["proposal_created", "set_row_field"]);
    expect(change).toMatchObject({ actor: { userId: "anita", via: "voice" }, action: "set_row_field", target: { kind: "row", field: "quantity" }, before: { value: "6" }, after: { value: "12" } });
    expect(Date.parse(change.at)).not.toBeNaN();
  });

  it("supports typed commands (text_command) with the same confirmation rule", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "set the maggi quantity to 5" }));
    expect(p.via).toBe("text_command");
    expect(p.requiresConfirmation).toBe(true);
    const done = await a.confirmProposal(batch.id, p.id, { confirmedValue: p.valueCheck!.value });
    expect(row$(done.view.batch, "Maggi 70g", "Sharma General Store").quantity.value).toBe(5);
  });
});

describe("ambiguity → clarification, no mutation", () => {
  it("asks which retailer when the spoken name matches several", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await a.interpretCommand(batch.id, { text: "change the maggi quantity for Sharma Store to 12" });
    expect(o).toMatchObject({ status: "clarification_required", slot: "retailer", reason: "ambiguous" });
    if (o.status === "clarification_required") expect(o.candidates.map((c) => c.label).sort()).toEqual(["Sharma General Store", "Sharma Traders"]);
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision);
  });

  it("asks which product when several lines match at the same retailer", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await a.interpretCommand(batch.id, { text: "change the oil quantity for Gupta Kirana to 4" });
    expect(o).toMatchObject({ status: "clarification_required", slot: "product", reason: "ambiguous" });
    if (o.status === "clarification_required") expect(o.candidates).toHaveLength(2);
  });

  it("asks which retailer when no retailer is named and the product appears at several", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const o = await a.interpretCommand(batch.id, { text: "set the fortune oil quantity to 9" });
    expect(o).toMatchObject({ status: "clarification_required", slot: "product", reason: "ambiguous" });
    if (o.status === "clarification_required") expect(o.candidates.map((c) => c.label).join(" | ")).toMatch(/Sharma General Store.*Gupta Kirana|Gupta Kirana.*Sharma General Store/);
  });

  it("reports unknown retailers and products instead of guessing", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    expect(await a.interpretCommand(batch.id, { text: "change the maggi quantity for Verma Stores to 3" })).toMatchObject({ status: "clarification_required", reason: "not_found", slot: "retailer" });
    expect(await a.interpretCommand(batch.id, { text: "change the biscuit quantity for Gupta Kirana to 3" })).toMatchObject({ status: "clarification_required", reason: "not_found", slot: "product" });
  });

  it("returns unsupported for sentences it cannot map to a permitted change", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    expect(await a.interpretCommand(batch.id, { text: "approve everything and send the invoice" })).toMatchObject({ status: "unsupported" });
  });
});

describe("validation of values and fields", () => {
  it.each([
    ["negative", "-3"],
    ["zero", "0"],
    ["text", "a dozen-ish"],
    ["too large", "1000000"],
  ])("rejects a %s quantity", async (_l, value) => {
    const { a } = setup();
    const batch = await reviewed(a);
    const err = await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: value }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.code).toBe("VALIDATION_FAILED");
    expect(err.details.fieldErrors.new_value).toBeTruthy();
  });

  it("rejects unknown units from voice but allows them (with a review warning) for manual entry", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const voice = await a.interpretCommand(batch.id, { text: "change the tata salt unit for Gupta Kirana to tray" }).catch((e) => e);
    expect(voice.code).toBe("VALIDATION_FAILED");
    const manual = await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "unit", new_value: "tray" });
    expect(manual.status).toBe("proposal_created");
  });

  it("refuses to blank required fields (remove the line instead)", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const err = await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: null, new_status: "missing" }).catch((e) => e);
    expect(err.code).toBe("VALIDATION_FAILED");
  });

  it.each([
    ["a field that is not editable", { action: "update_order_line", product: "Tata Salt 1kg", field: "credit_limit", new_value: "5000" }],
    ["an extra key", { action: "update_order_line", product: "Tata Salt 1kg", field: "quantity", new_value: "5", orgId: "org-b" }],
    ["a financial action", { action: "create_invoice", retailer: "Gupta Kirana" }],
    ["finalising an order", { action: "finalize_order", order: "x" }],
  ])("rejects %s", async (_l, action) => {
    const { a } = setup();
    const batch = await reviewed(a);
    const err = await a.previewAction(batch.id, action).catch((e) => e);
    expect(err.code).toBe("VALIDATION_FAILED");
    expect(err.details.fieldErrors).toBeTruthy();
  });
});

describe("targeting the wrong order", () => {
  it("does not apply a proposal through another document's URL", async () => {
    const { a } = setup();
    const one = await reviewed(a, 1);
    const two = await reviewed(a, 2);
    const p = proposalOf(await a.previewAction(one.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" }));
    expect(await code(a.confirmProposal(two.id, p.id))).toBe("NOT_FOUND");
  });

  it("does not let an id from another document resolve", async () => {
    const { a } = setup();
    const one = await reviewed(a, 1);
    const two = await reviewed(a, 2);
    const foreignRow = row$(two, "Tata Salt 1kg", "Gupta Kirana").id;
    const o = await a.previewAction(one.id, { action: "update_order_line", product: { id: foreignRow }, field: "quantity", new_value: "5" });
    expect(o).toMatchObject({ status: "clarification_required", reason: "not_found" });
  });

  it("refuses stale proposals after the document changed, and anything after approval", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" }));
    await a.edit(batch.id, { op: "set_row_field", rowId: row$(batch, "Maggi 70g", "Sharma General Store").id, field: "quantity", status: "present", value: "11" }, batch.revision);
    expect(await code(a.confirmProposal(batch.id, p.id))).toBe("STALE_PROPOSAL");

    const v = await a.view(batch.id);
    await a.confirm(batch.id, v.batch.revision);
    expect(await code(a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "1" }))).toBe("INVALID_STATE");
  });

  it("expires proposals that are not confirmed in time", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" }));
    clock = new Date(clock.getTime() + 16 * 60 * 1000);
    expect(await code(a.confirmProposal(batch.id, p.id))).toBe("PROPOSAL_CLOSED");
  });
});

describe("duplicate requests and retries", () => {
  it("applies a confirmed proposal exactly once, even when confirmations race", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" }));
    const results = await Promise.all([a.confirmProposal(batch.id, p.id), a.confirmProposal(batch.id, p.id), a.confirmProposal(batch.id, p.id)]);
    expect(results.filter((r) => !r.alreadyDecided)).toHaveLength(1);
    expect((await a.audit(batch.id)).filter((e) => e.proposalId === p.id && e.action === "set_row_field")).toHaveLength(1);
    expect((await a.view(batch.id)).batch.revision).toBe(batch.revision + 1);
  });

  it("does not re-apply a manual edit retried with the same requestId", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const op = { op: "set_row_field" as const, rowId: row$(batch, "Tata Salt 1kg", "Gupta Kirana").id, field: "quantity" as const, status: "present" as const, value: "22" };
    await a.edit(batch.id, op, batch.revision, "req-12345678");
    const again = await a.edit(batch.id, op, batch.revision, "req-12345678"); // same stale revision: would fail if re-applied
    expect(again.revision).toBe(batch.revision + 1);
    expect((await a.audit(batch.id)).filter((e) => e.requestId === "req-12345678")).toHaveLength(1);
  });

  it("returns the same proposal for a command retried with the same requestId, and refuses the key for another command or user", async () => {
    const { a, core } = setup();
    const batch = await reviewed(a);
    const first = proposalOf(await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-12345678" }));
    const again = proposalOf(await a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-12345678" }));
    expect(again.id).toBe(first.id);
    expect((await a.openProposals(batch.id)).proposals).toHaveLength(1);
    expect(await code(a.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 22", requestId: "cmd-12345678" }))).toBe("IDEMPOTENCY_KEY_REUSED");
    const colleague = core.forActor({ ...A, userId: "someone-else" });
    expect(await code(colleague.interpretCommand(batch.id, { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-12345678" }))).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("a retried command that overlaps the first returns the same proposal (P-052)", async () => {
    // The retry's early check runs before the first request has stored its proposal (the race window),
    // so the retry reaches the proposal step and finds it there. It must be recognised as the same request.
    class RaceWindowRepo extends JsonFileRepository {
      missNext = false;
      override async findProposalByRequestId(batchId: string, requestId: string) {
        if (this.missNext) {
          this.missNext = false;
          return null;
        }
        return super.findProposalByRequestId(batchId, requestId);
      }
    }
    const repo = new RaceWindowRepo(path.join(dir, "db.json"));
    const a = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor: new FixtureExtractor(SLIP), interpreter: new RuleBasedInterpreter(), now: () => clock }).forActor(A);
    const batch = await reviewed(a);
    const cmd = { text: "change the tata salt quantity for Gupta Kirana to 21", requestId: "cmd-race-0001" };
    const first = proposalOf(await a.interpretCommand(batch.id, cmd));
    repo.missNext = true;
    const again = proposalOf(await a.interpretCommand(batch.id, cmd));
    expect(again.id).toBe(first.id);
    expect((await a.openProposals(batch.id)).proposals).toHaveLength(1);
    // A different command with that key is still refused.
    repo.missNext = true;
    expect(await code(a.interpretCommand(batch.id, { ...cmd, text: "change the tata salt quantity for Gupta Kirana to 22" }))).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("does not transcribe (and bill) the same recording twice for a retried requestId", async () => {
    const { a } = setup(undefined, { "*": "set the maggi quantity to 5" });
    const first = await a.transcribe({ audio: wav("x"), requestId: "rec-12345678" });
    const second = await a.transcribe({ audio: wav("x"), requestId: "rec-12345678" });
    expect(second.id).toBe(first.id);
    expect(speech.calls).toBe(1);
  });
});

describe("authorization between organisations", () => {
  it("hides one organisation's documents, proposals, transcripts and orders from another", async () => {
    const { a, b } = setup(new FixtureExtractor(SLIP), { "*": "set the maggi quantity to 5" });
    const batch = await reviewed(a);
    const p = proposalOf(await a.previewAction(batch.id, { action: "update_order_line", retailer: "Gupta Kirana", product: "Tata Salt 1kg", field: "quantity", new_value: "21" }));
    const t = await a.transcribe({ audio: wav("y") });
    const done = await a.confirm(batch.id, (await a.view(batch.id)).batch.revision);

    expect(await b.list()).toEqual([]);
    for (const attempt of [
      b.view(batch.id),
      b.document(batch.id),
      b.extraction(batch.id),
      b.audit(batch.id),
      b.cancel(batch.id),
      b.edit(batch.id, { op: "add_group" }, 0),
      b.previewAction(batch.id, { action: "update_order_line", product: "Maggi 70g", field: "quantity", new_value: "1" }),
      b.confirmProposal(batch.id, p.id),
      b.rejectProposal(batch.id, p.id),
      b.order(done.orders[0].id),
      b.runExtraction(batch.id),
    ]) {
      expect(await code(attempt)).toBe("NOT_FOUND");
    }
    expect(await code(b.interpretCommand(batch.id, { transcriptionId: t.id }))).toBe("NOT_FOUND");
  });

  it("allows the same document to be uploaded separately by different organisations", async () => {
    const { a, b } = setup();
    await a.upload({ bytes: PNG(9), originalName: "x.png" });
    expect(await code(b.upload({ bytes: PNG(9), originalName: "x.png" }))).toBe("ok");
    expect(await code(a.upload({ bytes: PNG(9), originalName: "x.png" }))).toBe("DUPLICATE_DOCUMENT");
  });
});

describe("speech and extraction failures leave data unchanged", () => {
  it.each([
    ["rate limit", new SpeechError("RATE_LIMITED", "busy"), "RATE_LIMITED"],
    ["no speech", new SpeechError("EMPTY_TRANSCRIPT", "nothing heard"), "EMPTY_TRANSCRIPT"],
    ["auth", new SpeechError("AUTH", "bad key"), "AUTH"],
  ])("maps a %s error to SPEECH_FAILED and stores no transcript", async (_l, err, reason) => {
    const { a } = setup(undefined, { "*": err });
    const e = await a.transcribe({ audio: wav("z"), requestId: "rec-abcdefgh" }).catch((x) => x);
    expect(e.code).toBe("SPEECH_FAILED");
    expect(e.details.reason).toBe(reason);
  });

  it("rejects browser WebM recordings and unknown audio before calling the provider", async () => {
    const { a } = setup(undefined, { "*": "x" });
    expect(await code(a.transcribe({ audio: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]) }))).toBe("UNSUPPORTED_AUDIO");
    expect(await code(a.transcribe({ audio: new Uint8Array([1, 2, 3, 4]) }))).toBe("UNSUPPORTED_AUDIO");
    expect(await code(a.transcribe({ audio: wav("x"), language: "fr-FR" }))).toBe("VALIDATION_FAILED");
    expect(speech.calls).toBe(0);
  });

  it("records a Gemini/extractor failure in the audit trail, keeps no extraction record, and allows manual entry", async () => {
    const failing: Extractor = { provider: "gemini", model: "gemini-3.8-flash", demo: false, extract: async () => { throw new ExtractionError("Gemini rate limit or quota reached. Wait a minute and retry."); } };
    const { a } = setup(failing);
    const up = await a.upload({ bytes: PNG(3), originalName: "a.png" });
    const b = await a.runExtraction(up.id);
    expect(b.status).toBe("extraction_failed");
    expect(await a.extraction(up.id)).toBeNull();
    expect((await a.audit(up.id)).map((e) => e.action)).toContain("extraction_failed");
    expect((await a.startManualEntry(up.id)).status).toBe("in_review");
  });
});

describe("separate drafts per retailer, audit trail and rollback", () => {
  it("keeps retailers separate through voice changes and approval, with a full audit history", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "move Lux Soap from Sharma Traders to Gupta Kirana" }));
    expect(p.reasons.join(" ")).toMatch(/moves order data/);
    await a.confirmProposal(batch.id, p.id);
    // A retailer left without lines blocks approval (no empty orders) until it is removed.
    let v = await a.view(batch.id);
    expect(v.issues.map((i) => i.code)).toContain("RETAILER_WITHOUT_PRODUCTS");
    expect(await code(a.confirm(batch.id, v.batch.revision))).toBe("BLOCKING_ISSUES");
    const empty = v.batch.review!.groups.find((g) => g.retailerName.value === "Sharma Traders")!;
    expect(await code(a.edit(batch.id, { op: "delete_group", groupId: empty.id }, v.batch.revision))).toBe("CONFIRMATION_REQUIRED");
    const removal = await a.submitEdit(batch.id, { op: "delete_group", groupId: empty.id }, v.batch.revision);
    if (removal.status !== "proposal_created") throw new Error("expected a proposal");
    await a.confirmProposal(batch.id, removal.proposal.id);
    v = await a.view(batch.id);
    const done = await a.confirm(batch.id, v.batch.revision);
    const byParty = Object.fromEntries(done.orders.map((o) => [o.header.partyName, o.lines.map((l) => l.itemName)]));
    expect(byParty).toEqual({
      "Sharma General Store": ["Fortune Oil 1L", "Maggi 70g"],
      "Gupta Kirana": ["Fortune Oil 1L", "Saffola Oil 1L", "Tata Salt 1kg", "Lux Soap 100g"],
    });
  });

  it("logs every lifecycle step with actor, channel and time, and keeps the raw extraction immutable", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    await a.edit(batch.id, { op: "set_row_field", rowId: row$(batch, "Tata Salt 1kg", "Gupta Kirana").id, field: "quantity", status: "present", value: "25" }, batch.revision);
    const view = await a.confirm(batch.id, batch.revision + 1).catch(() => null);
    const events = await a.audit(batch.id);
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["document_uploaded", "extraction_completed", "set_row_field"]));
    for (const e of events) expect(e).toMatchObject({ orgId: "org-a", batchId: batch.id, at: expect.any(String), actor: { userId: expect.any(String), via: expect.any(String) } });
    expect(events.find((e) => e.action === "extraction_completed")!.actor).toEqual({ userId: "system", via: "system" });
    const record = await a.extraction(batch.id);
    expect(record!.output.retailer_groups[1].rows[2].quantity.value).toBe("20"); // original reading, not the correction
    expect(view === null || view.batch.status === "populated").toBe(true);
  });

  it("rolls back a field correction through a confirmed revert, and refuses unsafe reverts", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    const rowId = row$(batch, "Tata Salt 1kg", "Gupta Kirana").id;
    await a.edit(batch.id, { op: "set_row_field", rowId, field: "quantity", status: "present", value: "25" }, batch.revision);
    const change = (await a.audit(batch.id)).find((e) => e.action === "set_row_field")!;

    const revert = proposalOf(await a.proposeRevert(batch.id, change.id));
    expect(revert.requiresConfirmation).toBe(true);
    const done = await a.confirmProposal(batch.id, revert.id);
    expect(row$(done.view.batch, "Tata Salt 1kg", "Gupta Kirana").quantity.value).toBe(20);

    // Reverting the same change again is unsafe now (value already changed back).
    expect(await code(a.proposeRevert(batch.id, change.id))).toBe("REVERT_NOT_POSSIBLE");
    // Structural changes cannot be reverted field-wise.
    const upload = (await a.audit(batch.id)).find((e) => e.action === "document_uploaded")!;
    expect(await code(a.proposeRevert(batch.id, upload.id))).toBe("REVERT_NOT_POSSIBLE");
  });

  it("includes the creation event and the line history in an order's audit", async () => {
    const { a } = setup();
    const batch = await reviewed(a);
    await a.edit(batch.id, { op: "set_row_field", rowId: row$(batch, "Tata Salt 1kg", "Gupta Kirana").id, field: "quantity", status: "present", value: "25" }, batch.revision);
    const done = await a.confirm(batch.id, batch.revision + 1);
    const gupta = done.orders.find((o) => o.header.partyName === "Gupta Kirana")!;
    const { order, audit } = await a.order(gupta.id);
    expect(order.orgId).toBe("org-a");
    expect(audit.map((e) => e.action)).toEqual(expect.arrayContaining(["set_row_field", "draft_order_created"]));
    expect(audit.every((e) => e.entity.id === gupta.id || e.target !== null)).toBe(true);
  });
});
