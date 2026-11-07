import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { findNumbers } from "./numbers";
import { MockSpeechToText, RuleBasedInterpreter, splitJoinedCaseWords } from "./offline";
import { understandCommand, words } from "./understand";

/**
 * D-079: numbers, natural (unstructured) commands and direct application on the voice-first screen.
 * Synthetic slip, temporary files, mock recogniser that "hears" the given sentence, no network.
 */

const nums = (text: string) => findNumbers(words(text)).filter((n) => !n.size).map((n) => ({ value: n.value, alternatives: n.alternatives }));

describe("numbers: digits, English and Hindi/Punjabi words, with what each may be confused with", () => {
  it.each([
    // 13/30, 15/50: digits and single English words keep their sound-alike; the Hindi words are distinct and certain.
    ["13", 13, ["30"]],
    ["30", 30, ["13"]],
    ["thirteen", 13, ["30"]],
    ["thirty", 30, ["13"]],
    ["terah", 13, []],
    ["tees", 30, []],
    ["15", 15, ["50"]],
    ["50", 50, ["15"]],
    ["fifteen", 15, ["50"]],
    ["pandrah", 15, []],
    ["pachaas", 50, []],
    ["panjah", 50, []],
    // 32/23: never swapped; neither is a sound-alike of the other.
    ["32", 32, []],
    ["23", 23, []],
    ["battees", 32, []],
    ["battis", 32, []],
    ["teis", 23, []],
    ["thirty two", 32, []],
    ["twenty three", 23, []],
    // 8/80
    ["8", 8, []],
    ["aath", 8, []],
    ["atth", 8, []],
    ["assi", 80, []],
    ["80", 80, ["18"]],
    ["eighty", 80, ["18"]],
    ["eight", 8, []],
  ])("quantity %j kar do → %d (may also be %j)", (spoken, value, alternatives) => {
    expect(nums(`quantity ${spoken} kar do`)).toEqual([{ value, alternatives }]);
  });

  it("mixed-language phrases: 'kar do' is never 2; 'do sau' is 200; sizes are not values; Devanagari digits read", () => {
    expect(nums("Colgate ki quantity 24 se 32 kar do")).toEqual([{ value: 24, alternatives: [] }, { value: 32, alternatives: [] }]);
    expect(nums("Colgate do sau kar do")).toEqual([{ value: 200, alternatives: [] }]);
    expect(nums("ek sau bees packet")).toEqual([{ value: 120, alternatives: [] }]);
    expect(nums("Colgate 100g ko teis kar do")).toEqual([{ value: 23, alternatives: [] }]);
    expect(nums("Atta 5 kg chaar bag kar do")).toEqual([{ value: 4, alternatives: [] }]);
    expect(nums("quantity ३२ kar do")).toEqual([{ value: 32, alternatives: [] }]);
    expect(nums("saat")).toEqual([{ value: 7, alternatives: ["60"] }]);
    expect(nums("quantity saath kar do")).toEqual([{ value: 60, alternatives: ["7"] }]);
    expect(nums("Good Day at Raju")).toEqual([]); // "at" is a word here, not 8
  });
});

const DOC = {
  retailers: ["Annapurna Stores", "Raju General Store", "Raju Kirana Store", "New Bharat Kirana"],
  products: [
    { name: "Surf Excel 1kg", retailer: "Annapurna Stores", quantity: "4", unit: "packet" },
    { name: "Good Day 100g", retailer: "Annapurna Stores", quantity: "2", unit: "case" },
    { name: "Colgate 100g", retailer: "Raju General Store", quantity: "24", unit: "piece" },
    { name: "Colgate 200g", retailer: "Raju Kirana Store", quantity: "6", unit: "piece" },
    { name: "Dettol Soap 75g", retailer: "Raju General Store", quantity: "1", unit: "box" },
    { name: "Hide & Seek 120g", retailer: "Raju General Store", quantity: "3", unit: "box" },
    { name: "Aashirvaad Atta 5kg", retailer: "New Bharat Kirana", quantity: "5", unit: "bag" },
  ],
};
const COLGATE_32 = { action: "update_order_line", retailer: "Raju General Store", product: "Colgate 100g", field: "quantity", new_value: "32" };

describe("natural commands: action, retailer, product, field and value from any sentence structure", () => {
  it.each([
    "Raju General Store mein Colgate 32 kar do.",
    "Raju General Store mein Colgate ki quantity 24 se 32 kar do.",
    "Raju General ke yahan jo Colgate hai usko 32 kar do",
    "Colgate ki quantity Raju General Store mein battees kar do",
    "Raju General Store wale Colgate ko 32 kar dena",
    "32 kar do Raju General Store ke Colgate ko",
    "Raju, General stores the Colgate battees kar do.", // as Gnani wrote it
    "Raju General Store mein Colgate thirty two kar do",
  ])("%j → Colgate 100g at Raju General Store → 32, certain", (text) => {
    expect(understandCommand(text, DOC)).toMatchObject({ kind: "action", action: COLGATE_32, certain: true });
  });

  it("the user's examples, with the conversation's context where the sentence leaves it out", () => {
    expect(understandCommand("Colgate ki quantity 24 se 32 karni hai.", DOC)).toMatchObject({ kind: "action", action: { product: "Colgate 100g", new_value: "32" } });
    const onColgate = { ...DOC, carry: { action: "update" as const, retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" as const } };
    expect(understandCommand("Quantity badha ke 32 kar dena.", onColgate)).toMatchObject({ kind: "action", action: COLGATE_32, certain: true });
    expect(understandCommand("32 kar do", onColgate)).toMatchObject({ kind: "action", action: COLGATE_32 });
    expect(understandCommand("Is retailer mein Surf ke packets 10 kar do.", { ...DOC, focusedRetailer: "Annapurna Stores" })).toMatchObject({
      kind: "action",
      action: { retailer: "Annapurna Stores", product: "Surf Excel 1kg", field: "quantity", new_value: "10" },
      certain: true,
    });
  });

  it("live 2026-11-05: 'is retailer' with a product that is not on that retailer's table is asked about", () => {
    expect(understandCommand("Is retailer mein good day thirty kar do", { ...DOC, focusedRetailer: "Raju General Store" })).toMatchObject({
      kind: "ask",
      missing: "retailer",
      reason: expect.stringMatching(/Good Day 100g is not on Raju General Store's table \(it is on Annapurna Stores\)/),
    });
  });

  it("live 2026-11-05: the whole interpreter reads 'attadi' as 'atta di' (exact name word only)", async () => {
    const r = await new RuleBasedInterpreter().interpret("New Bharat kirana vich attadi quantity das cardo.", DOC);
    expect(r).toMatchObject({ kind: "action", action: { action: "update_order_line", new_value: "10" } });
    expect(JSON.stringify(r)).not.toMatch(/attadi/i);
    // A word whose stem is not a name word is left as heard.
    expect(splitJoinedCaseWords("kalgatki quantity das kar do", DOC)).toBe("kalgatki quantity das kar do");
    expect(splitJoinedCaseWords("colgateki quantity das kar do", DOC)).toBe("colgate ki quantity das kar do");
  });

  it("live 2026-11-05: a case word joined to the name ('attadi') still finds the product", () => {
    expect(understandCommand("New Bharat kirana vich attadi quantity das cardo", DOC)).toMatchObject({ kind: "action", action: { product: "Aashirvaad Atta 5kg", new_value: "10" }, certain: true });
  });

  it("live 2026-11-05: 'mine' (Gnani's spelling of 'mein' after a pause) is read as 'mein'", async () => {
    const r = await new RuleBasedInterpreter().interpret("Raju General Store. Mine Colgate ki quantity chalis kar do.", DOC);
    expect(r).toMatchObject({ kind: "action", action: { action: "update_order_line", new_value: "40" } });
    expect(JSON.stringify(r)).toMatch(/Raju General Store|raju general store/);
  });

  it("live 2026-11-05 (F3): a number said with 'se' is the old value — without the new one it is asked, never applied", async () => {
    const r = await new RuleBasedInterpreter().interpret("Raju General Store mein Colgate ki quantity chaalis se. Bat is carni hai.", DOC);
    expect(r).toMatchObject({ kind: "ask", missing: "value" });
    expect(understandCommand("Colgate ki quantity 24 se", DOC)).toMatchObject({ kind: "ask", missing: "value" });
    // With both numbers the new one is used, as before.
    expect(understandCommand("Raju General Store mein Colgate ki quantity 24 se 32 kar do", DOC)).toMatchObject({ kind: "action", action: { new_value: "32" } });
  });

  it("live 2026-11-05 (F2): 'may' is Gnani's spelling of 'mein' — not part of the product name", async () => {
    const r = await new RuleBasedInterpreter().interpret("Annapurna stores may Maggie. paanch packet add kar do.", DOC);
    expect(r).toMatchObject({ kind: "action", action: { action: "add_order_line", retailer: "Annapurna Stores", product_name: "Maggie", quantity: "5", unit: "packet" } });
  });

  it("live 2026-11-05 (Production F10): 'Pitchla change undo kardo' is an undo", async () => {
    expect(await new RuleBasedInterpreter().interpret("Pitchla change undo kardo.", DOC)).toMatchObject({ kind: "undo" });
    expect(await new RuleBasedInterpreter().interpret("pitchle change undo kar do", DOC)).toMatchObject({ kind: "undo" });
  });

  it("Gnani's spellings of names are matched to the names on the document", () => {
    expect(understandCommand("Anapana stores mein surf excel chaar packet kar do", DOC)).toMatchObject({ action: { retailer: "Annapurna Stores", product: "Surf Excel 1kg", new_value: "4" }, certain: true });
    expect(understandCommand("New Bharat mein Aashirwad atta ki quantity panj kar do", DOC)).toMatchObject({ action: { retailer: "New Bharat Kirana", product: "Aashirvaad Atta 5kg", new_value: "5" } });
  });

  it("other fields and actions, in any order", () => {
    expect(understandCommand("Colgate ka rate 48 kar do Raju General Store mein", DOC)).toMatchObject({ action: { field: "selling_rate", new_value: "48", product: "Colgate 100g" } });
    expect(understandCommand("Raju General Store se Dettol hata do", DOC)).toMatchObject({ action: { action: "remove_order_line", product: "Dettol Soap 75g", retailer: "Raju General Store" } });
    expect(understandCommand("Dettol nahi chahiye Raju General Store ko", DOC)).toMatchObject({ action: { action: "remove_order_line", product: "Dettol Soap 75g" } });
    expect(understandCommand("Good Day ko New Bharat Kirana mein shift kar do", DOC)).toMatchObject({ action: { action: "move_order_line", product: "Good Day 100g", to_retailer: "New Bharat Kirana" } });
    expect(understandCommand("Annapurna Stores mein Maggi ke 5 packet add kar do", DOC)).toMatchObject({ action: { action: "add_order_line", retailer: "Annapurna Stores", product_name: "Maggi", quantity: "5", unit: "packet" }, certain: true });
  });

  it("missing parts are asked for, one at a time, never guessed", () => {
    expect(understandCommand("Raju General Store mein Colgate kar do", DOC)).toMatchObject({ kind: "ask", missing: "value" });
    expect(understandCommand("Raju General Store mein quantity 32 kar do", DOC)).toMatchObject({ kind: "ask", missing: "product" });
    expect(understandCommand("Is retailer mein Surf 10 kar do", DOC)).toMatchObject({ kind: "ask", missing: "retailer" });
    expect(understandCommand("Annapurna Stores mein Maggi 5 add kar do", DOC)).toMatchObject({ kind: "ask", missing: "unit", carry: { product: "Maggi", value: "5" } });
    expect(understandCommand("Surf 24 32 kar do", DOC)).toMatchObject({ kind: "ask", missing: "which_number", options: ["24", "32"] });
  });

  it("similar or unknown names are passed on as heard (the server asks), never replaced by a near name", () => {
    // Two "Raju" shops, two Colgates: the name as heard goes to the server, which asks which one.
    expect(understandCommand("Raju mein Colgate 32 kar do", DOC)).toMatchObject({ kind: "action", certain: false });
    // A shop that is not on the document is not dropped (the change would hit another shop's line).
    expect(understandCommand("Sharma store mein Colgate 32 kar do", DOC)).toMatchObject({ kind: "action", action: { retailer: "Sharma Store" }, certain: false });
    expect(understandCommand("Raju General Store mein kalgat 32 kar do", DOC)).toMatchObject({ kind: "action", action: { product: "Kalgat" }, certain: false });
  });

  it("a number that does not fit the line is not certain: wrong 'from', a large jump, another unit, a sound-alike", () => {
    expect(understandCommand("Raju General Store mein Colgate 20 se 32 kar do", DOC)).toMatchObject({ certain: false, notes: [expect.stringMatching(/stored quantity is 24/)] });
    expect(understandCommand("Raju General Store mein Colgate 240 kar do", DOC)).toMatchObject({ certain: false });
    expect(understandCommand("Raju General Store mein Colgate 32 box kar do", DOC)).toMatchObject({ certain: false });
    expect(understandCommand("Raju General Store mein Colgate 30 kar do", DOC)).toMatchObject({ certain: false, alternatives: ["13"] });
    expect(understandCommand("Hide and seek 5 aur badha do", DOC)).toMatchObject({ action: { new_value: "8" }, certain: false });
  });

  it("bulk changes and delivery clauses are left to the rules that refuse or report them", () => {
    expect(understandCommand("saari quantity 10 kar do", DOC)).toBeNull();
    expect(understandCommand("Raju General Store mein Colgate 32 kar do, baaki kal bhejna", DOC)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through the service: direct application, questions, choices, idempotency, undo.

const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string, unit = "pcs") => ({ product_name: f(name), quantity: f(qty), unit: f(unit), selling_rate: f(null), discount_or_scheme: f(null) });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Surf Excel 1kg", "4", "packet")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24"), row("Dettol Soap 75g", "1", "box")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-natural-"));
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
    now: () => new Date("2026-11-05T09:00:00Z"),
  });
  const a = core.forActor({ userId: "anita", orgId: "org-a" });
  const up = await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]), originalName: "s.png" });
  const batch = await a.runExtraction(up.id);
  return { a, id: batch.id };
}
type Api = Awaited<ReturnType<typeof setup>>["a"];
const qty = async (a: Api, id: string, name: string) => (await a.view(id)).batch.review!.rows.find((r) => r.productName.value === name)?.quantity.value ?? null;
const speak = async (a: Api, id: string, sentence: string, extra: { requestId?: string; carry?: object; directApply?: boolean } = {}) => {
  const t = await a.transcribe({ audio: textAsWav(sentence), batchId: id });
  return a.interpretCommand(id, { transcriptionId: t.id, requestId: extra.requestId, directApply: extra.directApply ?? true, context: extra.carry ? { carry: extra.carry } : undefined });
};
const audit = async (a: Api, id: string) => (await a.audit(id)).map((e) => `${e.actor.via}:${e.action}`);

describe("voice-first: a complete, clear command is applied at once (D-079)", () => {
  it("'Raju General Store mein Colgate ki quantity 24 se 32 kar do' → applied, audited, no second confirmation or typing", async () => {
    const { a, id } = await setup();
    const o = await speak(a, id, "Raju General Store mein Colgate ki quantity 24 se 32 kar do");
    expect(o).toMatchObject({ status: "applied", proposal: { status: "applied", via: "voice", action: { action: "update_order_line" } }, carry: { retailer: "Raju General Store", product: "Colgate 100g", field: "quantity" } });
    expect(await qty(a, id, "Colgate 100g")).toBe(32);
    const trail = await audit(a, id);
    expect(trail.slice(-2)).toEqual(["voice:proposal_created", "voice:set_row_field"]);
  });

  it("without directApply (other screens) the same command still waits for confirmation", async () => {
    const { a, id } = await setup();
    const o = await speak(a, id, "Raju General Store mein Colgate 32 kar do", { directApply: false });
    expect(o.status).toBe("proposal_created");
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
  });

  it("a repeated request (same id) returns what it did and is never applied twice", async () => {
    const { a, id } = await setup();
    const first = await speak(a, id, "Raju General Store mein Colgate 32 kar do", { requestId: "req-natural-001" });
    const t = (await a.view(id)).batch.revision;
    const again = await a.interpretCommand(id, { transcriptionId: (first as { proposal: { transcriptionId: string } }).proposal.transcriptionId, requestId: "req-natural-001", directApply: true });
    expect(again).toMatchObject({ status: "applied", replayed: true });
    expect((await a.view(id)).batch.revision).toBe(t);
  });

  it("undo is applied directly too, and puts the number back", async () => {
    const { a, id } = await setup();
    await speak(a, id, "Raju General Store mein Colgate 32 kar do");
    const u = await speak(a, id, "pichla change undo kar do");
    expect(u.status).toBe("applied");
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
  });

  it("a number that may have been misheard is never applied: the choices are offered; a choice applies it", async () => {
    const { a, id } = await setup();
    const o = await speak(a, id, "Raju General Store mein Colgate 30 kar do");
    expect(o).toMatchObject({ status: "ask", missing: "which_number", options: ["30", "13"], carry: { product: "Colgate 100g", retailer: "Raju General Store" } });
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
    const carry = (o as Extract<ActionOutcome, { status: "ask" }>).carry;
    const chosen = await a.interpretCommand(id, { text: "13", directApply: true, context: { carry, chosenValue: "13" } });
    expect(chosen.status).toBe("applied");
    expect(await qty(a, id, "Colgate 100g")).toBe(13);
  });

  it("a doubtful quantity asks to be typed, changes nothing, and the typed number changes only that line (D-095)", async () => {
    const { a, id } = await setup();
    const before = (await a.view(id)).batch.review!.rows.map((r) => [r.id, r.quantity.value, r.rate.value, r.unit.value]);
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(o).toMatchObject({ status: "ask", enterQuantity: true, quantityFor: "Colgate 100g · Raju General Store" });
    expect(o.reply?.spoken).toBe("Quantity sunai nahi di, bhaiya.");
    expect(o.reply?.spoken).not.toMatch(/ho gaya/i);
    expect((await a.view(id)).batch.review!.rows.map((r) => [r.id, r.quantity.value, r.rate.value, r.unit.value])).toEqual(before);

    const typed = await a.interpretCommand(id, { text: "27", directApply: true, context: { carry: o.carry, chosenValue: "27", lastLanguage: "hinglish", tapped: true } });
    expect(typed.status).toBe("applied");
    expect(typed.reply?.spoken).toBe("Ho gaya, bhaiya.");
    const after = (await a.view(id)).batch.review!.rows.map((r) => [r.id, r.quantity.value, r.rate.value, r.unit.value]);
    const changed = after.filter((row, i) => JSON.stringify(row) !== JSON.stringify(before[i]));
    expect(changed).toHaveLength(1);
    expect(changed[0][1]).toBe(27);
    expect(await qty(a, id, "Colgate 100g")).toBe(27);
  });

  it("a typed quantity meets the same rules as any other, and leaves an audit trail (D-095)", async () => {
    const { a, id } = await setup();
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    for (const value of ["0", "100001"]) await expect(a.interpretCommand(id, { text: value, directApply: true, context: { carry: o.carry, chosenValue: value } })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
    await a.interpretCommand(id, { text: "27", directApply: true, context: { carry: o.carry, chosenValue: "27" } });
    const audit = await a.audit(id);
    expect(audit.some((e) => e.action === "set_row_field" && (e.after as { value?: string } | null)?.value === "27")).toBe(true);
  });

  it("only a quantity it can complete is typed: a rate and a new line with no unit stay questions (D-095)", async () => {
    const { a, id } = await setup();
    const rate = (await speak(a, id, "Raju General Store mein Colgate ka rate kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(rate).toMatchObject({ status: "ask", missing: "value" });
    expect(rate.enterQuantity).toBeUndefined();
    const added = (await speak(a, id, "Raju General Store mein Vim Bar add kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(added.status).toBe("ask");
    expect(added.enterQuantity).toBeUndefined();
  });

  it("saying the number again (a clear Hindi word) completes the same command", async () => {
    const { a, id } = await setup();
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    const again = await speak(a, id, "tees", { carry: o.carry });
    expect(again.status).toBe("applied");
    expect(await qty(a, id, "Colgate 100g")).toBe(30);
  });

  it("a missing number is asked for; the answer completes the command", async () => {
    const { a, id } = await setup();
    const o = (await speak(a, id, "Raju General Store mein Colgate kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(o).toMatchObject({ status: "ask", missing: "value" });
    expect(await speak(a, id, "battees kar do", { carry: o.carry })).toMatchObject({ status: "applied" });
    expect(await qty(a, id, "Colgate 100g")).toBe(32);
  });

  it("removing a line is never applied without one confirmation (no number to type)", async () => {
    const { a, id } = await setup();
    const o = await speak(a, id, "Raju General Store se Dettol hata do");
    expect(o).toMatchObject({ status: "proposal_created", proposal: { requiresConfirmation: true, valueCheck: null } });
    expect(await qty(a, id, "Dettol Soap 75g")).toBe(1);
  });

  it("an unknown retailer or product is asked about; nothing changes", async () => {
    const { a, id } = await setup();
    expect(await speak(a, id, "Sharma store mein Colgate 32 kar do")).toMatchObject({ status: "clarification_required", slot: "retailer", reason: "not_found" });
    expect(await speak(a, id, "Raju General Store mein Pepsodent 32 kar do")).toMatchObject({ status: "clarification_required", slot: "product" });
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
  });

  it("a doubtful (not sound-alike) value is shown once, filled in — never typed", async () => {
    const { a, id } = await setup();
    const o = await speak(a, id, "Raju General Store mein Colgate 20 se 32 kar do");
    expect(o).toMatchObject({ status: "proposal_created", proposal: { valueCheck: { value: "32", mustRetype: false } } });
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
  });

  it("other organisations' documents stay out of reach", async () => {
    const { id } = await setup();
    const core = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo: new JsonFileRepository(path.join(dir, "db.json")),
      extractor: new FixtureExtractor(SLIP),
      speech: new MockSpeechToText({}, { echo: true }),
      interpreter: new RuleBasedInterpreter(),
    });
    const other = core.forActor({ userId: "bharat", orgId: "org-b" });
    await expect(other.interpretCommand(id, { text: "Raju General Store mein Colgate 32 kar do", directApply: true })).rejects.toBeInstanceOf(ServiceError);
  });
});

describe("is the command complete yet? (D-081: send as soon as the person has finished)", () => {
  it.each([
    // The user's examples, cut where people pause to think, and finished.
    ["Raju General Store mein", false],
    ["Raju General Store mein Colgate ki quantity 32 kar do", true],
    ["Annapurna Stores mein Maggi", false],
    ["Annapurna Stores mein Maggi 5 packet add kar do", true],
    ["Colgate ki quantity 24 se", false],
    ["Colgate ki quantity 24 se 32 karni hai", true],
    ["Raju General Store mein Colgate 32 kar do", true],
    // More unfinished shapes: a field word, a possessive, "aur", a filler, a name without a verb or number.
    ["Raju General Store mein Colgate ki quantity", false],
    ["Raju General Store mein Colgate ki", false],
    ["Raju General Store mein Colgate 32 kar do aur", false],
    ["Raju General Store mein umm", false],
    ["Raju ke yahan jo Colgate hai", false],
    // Live 2026-11-05: Gnani heard the unfinished "… chaalis se" as "… chaalis hai" — no verb, not an instruction yet.
    ["Raju General Store mein Colgate ki quantity chaalis hai", false],
    ["Raju General Store mein Colgate 32", false],
    // Finished: short commands, undo, questions, a place word after the verb, a number to choose.
    ["pichla change undo kar do", true],
    ["kya missing hai", true],
    ["Dettol hata do Raju General Store se", true],
    ["Raju General Store mein Colgate 30 kar do", true],
    ["Colgate 32 chahiye Raju General Store ko", true],
  ])("%j → complete: %s", async (text, complete) => {
    const { a, id } = await setup();
    expect(await a.commandComplete(id, text)).toBe(complete);
  });

  it("a command spoken in two parts is read as one sentence, applied once, and audited with the whole sentence", async () => {
    const { a, id } = await setup();
    const p1 = await a.transcribe({ audio: textAsWav("Raju General Store mein"), batchId: id });
    const p2 = await a.transcribe({ audio: textAsWav("Colgate ki quantity 32 kar do"), batchId: id });
    const o = await a.interpretCommand(id, { transcriptionIds: [p1.id, p2.id], requestId: "req-two-parts-01", directApply: true });
    expect(o).toMatchObject({ status: "applied", proposal: { transcript: "Raju General Store mein Colgate ki quantity 32 kar do" } });
    expect(await qty(a, id, "Colgate 100g")).toBe(32);
    const again = await a.interpretCommand(id, { transcriptionIds: [p1.id, p2.id], requestId: "req-two-parts-01", directApply: true });
    expect(again).toMatchObject({ status: "applied", replayed: true });
    expect((await a.audit(id)).filter((e) => e.action === "set_row_field")).toHaveLength(1);
  });

  it("parts recorded by someone else cannot be used", async () => {
    const { a, id } = await setup();
    const p1 = await a.transcribe({ audio: textAsWav("Raju General Store mein"), batchId: id });
    const core = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo: new JsonFileRepository(path.join(dir, "db.json")),
      extractor: new FixtureExtractor(SLIP),
      speech: new MockSpeechToText({}, { echo: true }),
      interpreter: new RuleBasedInterpreter(),
    });
    const colleague = core.forActor({ userId: "ravi", orgId: "org-a" });
    await expect(colleague.interpretCommand(id, { transcriptionIds: [p1.id], directApply: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
