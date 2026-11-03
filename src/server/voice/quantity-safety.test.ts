import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { MockSpeechToText, RuleBasedInterpreter } from "./offline";

/**
 * Spoken quantities after Gnani Stage B (D-033): "30 for" was heard as "34" twice, so a
 * spoken or typed quantity is applied only with the exact number the employee confirms,
 * can be corrected before applying, and cancelling or correcting leaves an audit trail.
 * Synthetic data, temporary files, no network.
 */

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f(name), quantity: f(qty), unit: f("pcs"), selling_rate: f(null), discount_or_scheme: f(null) });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Surf Excel 1kg", "4")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24"), row("Dettol Soap 75g", "1"), row("Hide & Seek 120g", "3")] },
    { retailer_name: f("New Bharat Kirana"), delivery_date_or_instructions: f(null), rows: [row("Aashirvaad Atta 5kg", "5")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-qty-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
    now: () => new Date("2026-10-20T09:00:00Z"),
  });
  const a = core.forActor({ userId: "anita", orgId: "org-a" });
  const b = core.forActor({ userId: "bharat", orgId: "org-b" });
  const up = await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]), originalName: "s.png" });
  const batch = await a.runExtraction(up.id);
  return { a, b, batch };
}
type Api = Awaited<ReturnType<typeof setup>>["a"];
const proposalOf = (o: ActionOutcome) => {
  if (o.status !== "proposal_created") throw new Error(`expected proposal, got ${JSON.stringify(o)}`);
  return o.proposal;
};
async function code(p: Promise<unknown>) {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
}
const qty = async (a: Api, id: string, product: string) => (await a.view(id)).batch.review!.rows.find((r) => r.productName.value === product)!.quantity.value;
const say = async (a: Api, batchId: string, sentence: string) => {
  const t = await a.transcribe({ audio: textAsWav(sentence), batchId });
  return a.interpretCommand(batchId, { transcriptionId: t.id });
};

describe("30 versus 34", () => {
  it("the Stage B transcript is not applied by a bare Apply or a different number; it can be corrected to 30, then undone", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await say(a, batch.id, "change colgate quantity to 34 raju general store"));
    expect(p.valueCheck).toEqual({ field: "quantity", value: "34", before: "24", mustRetype: true, alternatives: ["30"] });
    expect(p.preview.question).toBe('Change the quantity of "Colgate 100g" for Raju General Store from "24" to "34"?');

    // 1. Apply without confirming the number → refused, nothing changes.
    expect(await code(a.confirmProposal(batch.id, p.id))).toBe("CONFIRMATION_REQUIRED");
    // 2. Confirming a different number than proposed → refused, nothing changes.
    expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: "30" }))).toBe("CONFIRMATION_REQUIRED");
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(24);

    // 3. Correct 34 → 30: a new validated proposal; the old one can no longer be applied.
    const fixed = proposalOf(await a.correctProposal(batch.id, p.id, "30"));
    expect(fixed.valueCheck).toEqual({ field: "quantity", value: "30", before: "24", mustRetype: false });
    expect(fixed.via).toBe("voice");
    expect(fixed.transcript).toBe("change colgate quantity to 34 raju general store");
    expect(fixed.reasons[0]).toBe("You corrected the quantity from 34 to 30.");
    expect(fixed.preview.question).toBe('Change the quantity of "Colgate 100g" for Raju General Store from "24" to "30"?');
    expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: "34" }))).toBe("PROPOSAL_CLOSED");
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(24);

    // 4. Confirm the corrected number → applied once; a retry is a no-op.
    await a.confirmProposal(batch.id, fixed.id, { confirmedValue: "30" });
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(30);
    expect((await a.confirmProposal(batch.id, fixed.id)).alreadyDecided).toBe(true);

    // Audit: every step, including the refusals and the correction.
    const trail = (await a.audit(batch.id)).filter((e) => e.proposalId === p.id || e.proposalId === fixed.id).map((e) => `${e.action}:${e.proposalId === p.id ? "old" : "new"}`);
    expect(trail).toEqual(["proposal_created:old", "confirmation_refused:old", "confirmation_refused:old", "proposal_created:new", "proposal_superseded:old", "set_row_field:new"]);
    const refused = (await a.audit(batch.id)).filter((e) => e.action === "confirmation_refused").map((e) => e.after);
    expect(refused).toEqual([
      { proposed: "34", confirmed: null, field: "quantity" },
      { proposed: "34", confirmed: "30", field: "quantity" },
    ]);

    // 5. Undo restores the original 24.
    const undo = proposalOf(await a.interpretCommand(batch.id, { text: "Undo my last change" }));
    await a.confirmProposal(batch.id, undo.id);
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(24);
  });

  it("even a clearly phrased spoken 30 is not pre-filled (D-052): it must be typed, and applies only with 30 confirmed", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await say(a, batch.id, "Change Colgate quantity to 30 for Raju General Store"));
    expect(p.valueCheck).toEqual({ field: "quantity", value: "30", before: "24", mustRetype: true, alternatives: ["13"] });
    expect(await code(a.confirmProposal(batch.id, p.id))).toBe("CONFIRMATION_REQUIRED");
    expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: "34" }))).toBe("CONFIRMATION_REQUIRED");
    await a.confirmProposal(batch.id, p.id, { confirmedValue: "30" });
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(30);
  });
});

describe("13 and 300", () => {
  it.each([
    ["Set the quantity of Dettol Soap to 13 for Raju General Store", "Dettol Soap 75g", "13", "1", 13],
    ["Set the quantity of Dettol Soap to thirteen for Raju General Store", "Dettol Soap 75g", "13", "1", 13],
    ["Set Aashirvaad Atta quantity to 300 for New Bharat Kirana", "Aashirvaad Atta 5kg", "300", "5", 300],
    ["Set Aashirvaad Atta quantity to three hundred for New Bharat Kirana", "Aashirvaad Atta 5kg", "300", "5", 300],
  ])("%j → confirm %s", async (sentence, product, value, before, stored) => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: sentence }));
    expect(p.valueCheck).toEqual({ field: "quantity", value, before, mustRetype: false });
    expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: "30" }))).toBe("CONFIRMATION_REQUIRED");
    await a.confirmProposal(batch.id, p.id, { confirmedValue: value });
    expect(await qty(a, batch.id, product)).toBe(stored);
  });

  it("13 heard but 30 meant: corrected before applying", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "Set the quantity of Dettol Soap to 13 for Raju General Store" }));
    const fixed = proposalOf(await a.correctProposal(batch.id, p.id, "30"));
    await a.confirmProposal(batch.id, fixed.id, { confirmedValue: "30" });
    expect(await qty(a, batch.id, "Dettol Soap 75g")).toBe(30);
  });
});

describe("ambiguous or invalid quantities", () => {
  it.each(["Change Colgate quantity to 30 40 for Raju General Store", "Change Colgate quantity to thirty forty for Raju General Store", "Change Colgate quantity to lots for Raju General Store"])(
    "%j is refused before any proposal exists",
    async (sentence) => {
      const { a, batch } = await setup();
      expect(await a.interpretCommand(batch.id, { text: sentence })).toMatchObject({ status: "unsupported" });
      expect((await a.audit(batch.id)).some((e) => e.action === "proposal_created")).toBe(false);
      expect(await qty(a, batch.id, "Colgate 100g")).toBe(24);
    },
  );

  it.each([["0"], ["-5"], ["abc"], ["1000000"], ["3.5.1"]])("correcting to %j is refused and the original proposal stays open", async (value) => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "Change Colgate quantity to 34 for Raju General Store" }));
    expect(await code(a.correctProposal(batch.id, p.id, value))).toBe("VALIDATION_FAILED");
    // Still pending and still needs the exact number.
    await a.confirmProposal(batch.id, p.id, { confirmedValue: "34" });
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(34);
  });

  it("only spoken/typed quantity or rate changes can be corrected; manual and move proposals have no number check", async () => {
    const { a, batch } = await setup();
    const move = proposalOf(await a.interpretCommand(batch.id, { text: "Move Hide and Seek to Annapurna Stores" }));
    expect(move.valueCheck).toBeNull();
    expect(await code(a.correctProposal(batch.id, move.id, "5"))).toBe("VALIDATION_FAILED");
    const manual = proposalOf(await a.previewAction(batch.id, { action: "update_order_line", product: "Colgate", retailer: "Raju General Store", field: "quantity", new_value: "40" }));
    expect(manual.valueCheck).toBeNull();
    await a.confirmProposal(batch.id, manual.id);
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(40);
  });
});

describe("cancellation and authorization", () => {
  it("cancelling leaves the data unchanged, closes the proposal and is audited", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "Change Colgate quantity to 34 raju general store" }));
    await a.rejectProposal(batch.id, p.id);
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(24);
    expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: "34" }))).toBe("PROPOSAL_CLOSED");
    expect(await code(a.correctProposal(batch.id, p.id, "30"))).toBe("PROPOSAL_CLOSED");
    expect((await a.audit(batch.id)).filter((e) => e.proposalId === p.id).map((e) => e.action)).toEqual(["proposal_created", "proposal_rejected"]);
    // Nothing to undo: the cancelled command never changed anything.
    expect(await a.interpretCommand(batch.id, { text: "Undo my last change" })).toMatchObject({ status: "unsupported" });
  });

  it("another organisation cannot confirm or correct the proposal", async () => {
    const { a, b, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "Change Colgate quantity to 30 for Raju General Store" }));
    expect(await code(b.correctProposal(batch.id, p.id, "31"))).toBe("NOT_FOUND");
    expect(await code(b.confirmProposal(batch.id, p.id, { confirmedValue: "30" }))).toBe("NOT_FOUND");
    expect(await qty(a, batch.id, "Colgate 100g")).toBe(24);
  });
});
