import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository } from "../adapters/local";
import { LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { readNumber, RuleBasedInterpreter } from "./offline";
import { FOCUSED_LINE, type InterpretContext } from "./ports";

/**
 * Regression tests for the command parser after the first real Gnani test (P-033):
 * "change colagate quantity to 34 raju general store" was not understood, and "of"/"for"
 * placement put the product or retailer in the wrong slot.
 */

const CONTEXT: InterpretContext = {
  retailers: ["Annapurna Stores", "Raju General Store", "New Bharat Kirana", "Raju Traders"],
  products: [],
};
const r = new RuleBasedInterpreter();
const parse = (t: string) => r.interpret(t, CONTEXT);

describe("readNumber: digits and spoken numbers", () => {
  it.each([
    ["13", "13", 1],
    ["30", "30", 1],
    ["34", "34", 1],
    ["300", "300", 1],
    ["1,000", "1,000", 1],
    ["2.5", "2.5", 1],
    ["-3", "-3", 1],
    ["minus 3", "-3", 2],
    ["thirteen", "13", 1],
    ["thirty", "30", 1],
    ["thirty four", "34", 2],
    ["three hundred", "300", 2],
    ["a hundred", "100", 2],
    ["one hundred and twenty", "120", 4],
    ["two thousand five hundred", "2500", 4],
  ])("%j → %s", (spoken, value, used) => {
    expect(readNumber(spoken.split(" "))).toEqual({ value, used });
  });

  it("stops at the first word that is not a number, so 'thirty for Raju' is 30 and not 34", () => {
    expect(readNumber(["thirty", "for", "raju"])).toEqual({ value: "30", used: 1 });
  });

  it.each([
    ["thirty forty", "30"],
    ["four five", "4"],
    ["thirty thirteen", "30"],
    ["fourteen five", "14"],
  ])("does not merge two spoken numbers: %j reads only %s", (spoken, value) => {
    expect(readNumber(spoken.split(" "))).toEqual({ value, used: 1 });
  });

  it.each([["lots"], ["for"], ["and"], ["hundred"]])("reads no number from %j", (w) => {
    expect(readNumber([w])).toBeNull();
  });
});

describe("update commands: one slot each for product, field, value and retailer", () => {
  it.each([
    ["Change Colgate quantity to 30 for Raju General Store.", { product: "Colgate", retailer: "Raju General Store", new_value: "30" }],
    ["Set the quantity of Colgate to 30 for Raju General Store.", { product: "Colgate", retailer: "Raju General Store", new_value: "30" }],
    ["Change the Colgate quantity for Raju General Store to 30", { product: "Colgate", retailer: "Raju General Store", new_value: "30" }],
    ["Set the quantity of Colgate for Raju General Store to 30", { product: "Colgate", retailer: "Raju General Store", new_value: "30" }],
    ["Update Colgate's quantity to 30 at Raju General Store", { product: "Colgate", retailer: "Raju General Store", new_value: "30" }],
    // D-079: understood from its parts; 13 sounds like 30, so both are offered and nothing is applied as heard.
    ["please make the Hide and Seek qty 13 for Raju General Store", { retailer: "Raju General Store", new_value: "13" }],
    ["Change Colgate quantity to thirty for Raju General Store", { new_value: "30", retailer: "Raju General Store" }],
    ["Change Colgate quantity to thirty four for Raju General Store", { new_value: "34", retailer: "Raju General Store" }],
    ["Change Colgate quantity to three hundred for Raju General Store", { new_value: "300", retailer: "Raju General Store" }],
    ["Change Aashirvaad Atta 5kg quantity to 300 for New Bharat Kirana", { product: "Aashirvaad Atta 5kg", retailer: "New Bharat Kirana", new_value: "300" }],
    ["Set Colgate quantity to 13", { product: "Colgate", new_value: "13" }],
    ["Change the rate of Surf Excel to 135 for Annapurna Stores", { field: "selling_rate", product: "Surf Excel", new_value: "135", retailer: "Annapurna Stores" }],
    ["Change Colgate unit to box for Raju General Store", { field: "unit", product: "Colgate", new_value: "box", retailer: "Raju General Store" }],
    ["Change the quantity to 30", { product: FOCUSED_LINE, new_value: "30" }],
    ["Set the quantity of this product to 30", { product: FOCUSED_LINE, new_value: "30" }],
  ])("%j", async (text, expected) => {
    const out = await parse(text);
    if (expected === null) {
      // "make … qty 13" has no "to": not a shape the rules accept, so it is refused, not guessed.
      expect(out.kind).toBe("unsupported");
      return;
    }
    expect(out.kind).toBe("action");
    if (out.kind !== "action") return;
    expect(out.action).toMatchObject({ action: "update_order_line", field: "quantity", ...expected });
    if (!("retailer" in expected)) expect(out.action).not.toHaveProperty("retailer");
    expect(out.notes ?? []).toEqual([]);
  });

  it("parses the real Gnani transcript and flags the possibly misheard number", async () => {
    const out = await parse("change colagate quantity to 34 raju general store");
    expect(out).toMatchObject({ kind: "action", action: { product: "colagate", retailer: "raju general store", new_value: "34" } });
    if (out.kind !== "action") return;
    expect(out.notes?.join(" ")).toMatch(/No "for" was heard between 34 and the retailer/);
    expect(out.notes?.join(" ")).toMatch(/"thirty for …" as "34"/);
  });

  it("accepts a missing 'for' only when the words resemble a retailer on this document", async () => {
    expect(await parse("Change Colgate quantity to 30 New Bharat Kirana")).toMatchObject({ kind: "action", action: { retailer: "New Bharat Kirana", new_value: "30" } });
    const out = await parse("Change Colgate quantity to 30 please hurry");
    expect(out).toMatchObject({ kind: "unsupported" });
    if (out.kind === "unsupported") expect(out.reason).toMatch(/understood the new value as 30, but not "please hurry"/);
  });

  it.each([
    ["Change Colgate quantity to lots for Raju General Store", /did not hear a number/],
    ["Change Colgate quantity to 30 40 for Raju General Store", /more than one number/],
    ["Change Colgate quantity to thirty forty", /more than one number/],
    ["Change Colgate quantity for Annapurna Stores to 30 for Raju General Store", /two retailers/],
    ["Change Colgate quantity and rate to 30", /more than one field/],
  ])("refuses instead of guessing: %j", async (text, reason) => {
    const out = await parse(text);
    expect(out.kind).toBe("unsupported");
    if (out.kind === "unsupported") expect(out.reason).toMatch(reason);
  });

  it("D-079: a change without a field word is a quantity change, and a sound-alike number is not certain", async () => {
    const out = await parse("Change Colgate to 30");
    expect(out).toMatchObject({ kind: "action", action: { action: "update_order_line", field: "quantity", new_value: "30" }, alternatives: ["13"], certain: false });
  });

  it("keeps the number and says so when a unit is spoken after it", async () => {
    const out = await parse("Change Colgate quantity to 30 boxes for Raju General Store");
    expect(out).toMatchObject({ kind: "action", action: { new_value: "30", retailer: "Raju General Store" } });
    if (out.kind === "action") expect(out.notes?.[0]).toMatch(/"boxes" was heard after the number; only the quantity changes/);
  });

  it("passes negative, zero and huge numbers through unchanged so the server's validation rules decide", async () => {
    for (const [spoken, value] of [["-3", "-3"], ["minus 3", "-3"], ["zero", "0"], ["1000000", "1000000"]]) {
      expect(await parse(`Set Colgate quantity to ${spoken}`)).toMatchObject({ kind: "action", action: { new_value: value } });
    }
  });
});

describe("other commands", () => {
  it.each([
    ["Move this product to Raju General Store.", { kind: "action", action: { action: "move_order_line", product: FOCUSED_LINE, to_retailer: "Raju General Store" } }],
    ["Move Hide and Seek from Raju General Store to Annapurna Stores", { kind: "action", action: { action: "move_order_line", product: "Hide and Seek", retailer: "Raju General Store", to_retailer: "Annapurna Stores" } }],
    ["Remove Colgate for Raju General Store", { kind: "action", action: { action: "remove_order_line", product: "Colgate", retailer: "Raju General Store" } }],
    ["Show products that need review.", { kind: "query", query: "needs_review" }],
    ["Which products need review?", { kind: "query", query: "needs_review" }],
    ["Undo my last change.", { kind: "undo" }],
    ["Add 5 box Lux Soap for Raju Traders", { kind: "action", action: { action: "add_order_line", quantity: "5", unit: "box", product_name: "Lux Soap", retailer: "Raju Traders" } }],
    ["Add twelve packets of Good Day for Raju Traders", { kind: "action", action: { action: "add_order_line", quantity: "12", unit: "packets", product_name: "Good Day" } }],
  ])("%j", async (text, expected) => {
    expect(await parse(text)).toMatchObject(expected);
  });
});

// ---------------------------------------------------------------------------
// Through the service: names resolved against the document, confirmation wording, no mutation.

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f(name), quantity: f(qty), unit: f("pcs"), selling_rate: f(null), discount_or_scheme: f(null) });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Surf Excel 1kg", "4"), row("Colgate 100g", "6")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24"), row("Dettol Soap 75g", "1"), row("Hide & Seek 120g", "3")] },
    { retailer_name: f("New Bharat Kirana"), delivery_date_or_instructions: f(null), rows: [row("Aashirvaad Atta 5kg", "5")] },
    { retailer_name: f("Raju Traders"), delivery_date_or_instructions: f(null), rows: [row("Good Day 100g", "2")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-parser-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    interpreter: new RuleBasedInterpreter(),
    now: () => new Date("2026-10-20T09:00:00Z"),
  });
  const a = core.forActor({ userId: "anita", orgId: "org-a" });
  const up = await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]), originalName: "s.png" });
  const batch = await a.runExtraction(up.id);
  return { a, batch };
}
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

describe("through the service", () => {
  it("shows the exact product, retailer, old and new quantity, plus the misheard-number warning, and changes nothing until confirmed", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "change colgate quantity to 34 raju general store" }));
    expect(p.preview.question).toBe('Change the quantity of "Colgate 100g" for Raju General Store from "24" to "34"?');
    expect(p.requiresConfirmation).toBe(true);
    expect(p.reasons[0]).toMatch(/No "for" was heard between 34/);
    expect(p.reasons.join(" ")).toMatch(/"thirty for …" as "34"/);
    expect((await a.view(batch.id)).batch.review).toEqual(batch.review);
  });

  it("the misspelled transcript 'colagate' matches no product: clarification, no change", async () => {
    const { a, batch } = await setup();
    const o = await a.interpretCommand(batch.id, { text: "change colagate quantity to 34 raju general store" });
    expect(o).toMatchObject({ status: "clarification_required", slot: "product", reason: "not_found" });
  });

  it("resolves multi-word product and retailer names against the document", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "Set the quantity of Aashirvaad Atta to 300 for New Bharat Kirana" }));
    expect(p.preview.question).toBe('Change the quantity of "Aashirvaad Atta 5kg" for New Bharat Kirana from "5" to "300"?');
    const h = proposalOf(await a.interpretCommand(batch.id, { text: "Change Hide and Seek quantity to thirteen for Raju General Store" }));
    expect(h.preview.question).toBe('Change the quantity of "Hide & Seek 120g" for Raju General Store from "3" to "13"?');
  });

  it("asks which line when the retailer is missing and the product is on two orders", async () => {
    const { a, batch } = await setup();
    const o = await a.interpretCommand(batch.id, { text: "Change Colgate quantity to 30" });
    expect(o).toMatchObject({ status: "clarification_required", slot: "product", reason: "ambiguous" });
    if (o.status === "clarification_required") expect(o.candidates.map((c) => c.label).sort()).toEqual(["Colgate 100g — Annapurna Stores", "Colgate 100g — Raju General Store"]);
  });

  it("asks which retailer when the name is ambiguous or unknown", async () => {
    const { a, batch } = await setup();
    expect(await a.interpretCommand(batch.id, { text: "Change Good Day quantity to 30 for Raju" })).toMatchObject({ status: "clarification_required", slot: "retailer", reason: "ambiguous" });
    expect(await a.interpretCommand(batch.id, { text: "Change Colgate quantity to 30 for Sharma Store" })).toMatchObject({ status: "clarification_required", slot: "retailer", reason: "not_found" });
  });

  it.each([
    ["negative", "Set Dettol Soap quantity to -3 for Raju General Store", "VALIDATION_FAILED"],
    ["zero", "Set Dettol Soap quantity to zero for Raju General Store", "VALIDATION_FAILED"],
    ["excessive", "Set Dettol Soap quantity to 1000000 for Raju General Store", "VALIDATION_FAILED"],
    ["malformed", "Set Dettol Soap quantity to 3.5.1 for Raju General Store", "VALIDATION_FAILED"],
  ])("refuses a %s quantity by the existing validation rules", async (_, text, expected) => {
    const { a, batch } = await setup();
    expect(await code(a.interpretCommand(batch.id, { text }))).toBe(expected);
  });

  it("interpreting any number of commands never changes order data", async () => {
    const { a, batch } = await setup();
    const commands = [
      "Change Colgate quantity to 30 for Raju General Store",
      "change colagate quantity to 34 raju general store",
      "Set the quantity of Colgate to 300 for Raju General Store",
      "Move Hide and Seek to Annapurna Stores",
      "Remove Dettol Soap for Raju General Store",
      "Change Colgate quantity to 30",
      "Change Good Day quantity to 30 for Raju",
      "Set Dettol Soap quantity to -3 for Raju General Store",
      "Set Colgate quantity to lots",
      "Show products that need review",
      "Approve this order",
      "Undo my last change",
      "Create an invoice for Raju General Store",
    ];
    for (const text of commands) await a.interpretCommand(batch.id, { text }).catch(() => undefined);
    const after = (await a.view(batch.id)).batch;
    expect(after.revision).toBe(batch.revision);
    expect(after.review).toEqual(batch.review);
    expect(after.status).toBe("in_review");
    expect((await a.view(batch.id)).orders).toHaveLength(0);
    const audit = await a.audit(batch.id);
    expect(audit.filter((e) => ["set_row_field", "move_row", "delete_row", "approved", "draft_order_created"].includes(e.action))).toEqual([]);
  });
});
