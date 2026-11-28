import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { matchOffered } from "./number-doubt";
import { findNumbers, HINDI_NUMBERS, NUMBER_WORDS } from "./numbers";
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
/** The same product, the same size, at two retailers: only the retailer tells the lines apart (D-098). */
const TWO_COLGATES: ExtractionOutput = {
  ...SLIP,
  retailer_groups: [
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24")] },
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24"), row("Surf Excel 1kg", "4", "packet")] },
  ],
};

async function setup(slip: ExtractionOutput = SLIP) {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(slip),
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

// Found in the end-to-end journey (D-105): a unit said in Hinglish was taken for a missing number, and the person was
// asked "What should the quantity be?" for a unit change.
describe("a unit change said in Hinglish (D-105)", () => {
  const UNIT = (unit: string) => ({ action: "update_order_line", retailer: "Raju General Store", product: "Colgate 100g", field: "unit", new_value: unit });
  it.each([
    ["Raju General Store mein Colgate ka unit box kar do", "box"],
    ["Raju General Store mein Colgate ki unit packet kar do", "packet"],
    ["Colgate ka unit Raju General Store mein pcs kar do", "piece"],
    ["Raju General Store ke Colgate ki unit case kar dijiye", "case"],
  ])("%j → the unit of Colgate 100g at Raju General Store becomes %s", (text, unit) => {
    expect(understandCommand(text, DOC)).toMatchObject({ kind: "action", action: UNIT(unit) });
  });

  it("no unit word: asks which unit, never for a number", () => {
    const o = understandCommand("Raju General Store mein Colgate ka unit change kar do", DOC);
    expect(o).toMatchObject({ kind: "ask", missing: "unit", carry: { field: "unit" } });
    expect(o && "reason" in o ? o.reason : "").not.toMatch(/quantity|number/i);
  });

  it("a quantity with a unit after the number is still a quantity change", () => {
    expect(understandCommand("Raju General Store mein Colgate 32 piece kar do", DOC)).toMatchObject({ kind: "action", action: { field: "quantity", new_value: "32" } });
  });
});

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

  const lines = async (a: Api, id: string) => (await a.view(id)).batch.review!.rows.map((r) => [r.id, r.quantity.value, r.rate.value, r.unit.value]);
  const answer = async (a: Api, id: string, words: string, o: Extract<ActionOutcome, { status: "ask" }>) => {
    const t = await a.transcribe({ audio: textAsWav(words), batchId: id });
    return a.interpretCommand(id, { transcriptionId: t.id, directApply: true, context: { carry: o.carry, offered: o.options } });
  };

  it("two possible quantities are offered as the server's own numbers, and nothing changes (D-096)", async () => {
    const { a, id } = await setup();
    const before = await lines(a, id);
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(o).toMatchObject({ status: "ask", chooseQuantity: true, options: ["30", "13"], quantityFor: "Colgate 100g · Raju General Store" });
    expect(o.reply?.spoken).toBe("30 ya 13, bhaiya?");
    expect(await lines(a, id)).toEqual(before);
  });

  it("a tapped number changes only that line, with the usual reply and audit (D-096)", async () => {
    const { a, id } = await setup();
    const before = await lines(a, id);
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    const tapped = await a.interpretCommand(id, { text: "13", requestId: "tap-00001", directApply: true, context: { carry: o.carry, chosenValue: "13", lastLanguage: "hinglish", tapped: true } });
    expect(tapped.status).toBe("applied");
    expect(tapped.reply?.spoken).toBe("Ho gaya, bhaiya. Colgate 100g ki quantity update kar di hai. Aur kuch change karna hai?");
    const after = await lines(a, id);
    const changed = after.filter((row, i) => JSON.stringify(row) !== JSON.stringify(before[i]));
    expect(changed).toHaveLength(1);
    expect(changed[0][1]).toBe(13);
    expect((await a.audit(id)).some((e) => e.action === "set_row_field" && (e.after as { value?: string } | null)?.value === "13")).toBe(true);
  });

  it("the same tap sent twice saves once: the request id returns what was done (D-096)", async () => {
    const { a, id } = await setup();
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    const send = () => a.interpretCommand(id, { text: "13", requestId: "tap-00002", directApply: true, context: { carry: o.carry, chosenValue: "13" } });
    const first = await send();
    const revision = (await a.view(id)).batch.revision;
    const events = (await a.audit(id)).length;
    const second = await send();
    expect([first.status, second.status]).toEqual(["applied", "applied"]);
    expect((await a.view(id)).batch.revision).toBe(revision);
    expect((await a.audit(id)).length).toBe(events);
  });

  it("a clear spoken answer saves through the same path (D-096)", async () => {
    const { a, id } = await setup();
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    const said = await answer(a, id, "tees kar do", o);
    expect(said.status).toBe("applied");
    expect(said.reply?.spoken).toBe("हो गया, भैया। Colgate 100g की quantity update कर दी है। और कुछ change करना है?"); // pure Hindi grammar: the same words, in its own script
    expect(await qty(a, id, "Colgate 100g")).toBe(30);
  });

  it.each([["outside the two", "99 kar do"], ["no number", "haan theek hai"], ["both", "tees nahi terah"], ["the same doubt again", "30 kar do"]])("an answer that settles nothing stays a question: %s (D-096)", async (_name, words) => {
    const { a, id } = await setup();
    const before = await lines(a, id);
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    const r = await answer(a, id, words, o);
    expect(r).toMatchObject({ status: "ask", chooseQuantity: true, notOffered: true, options: ["30", "13"] });
    expect(r.reply?.text).toMatch(/30.*13/);
    expect(r.reply?.spoken).not.toMatch(/ho gaya/i);
    expect(await lines(a, id)).toEqual(before);
  });

  it("the quantities and limits are the server's, whatever a request says (D-096)", async () => {
    const { a, id } = await setup();
    const o = (await speak(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    for (const value of ["0", "100001"]) await expect(a.interpretCommand(id, { text: value, directApply: true, context: { carry: o.carry, chosenValue: value } })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await qty(a, id, "Colgate 100g")).toBe(24);
  });

  it("no two honest choices means no dialog: no number heard, a rate, or a new line with no unit (D-096)", async () => {
    const { a, id } = await setup();
    const none = (await speak(a, id, "Raju General Store mein Colgate kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(none).toMatchObject({ status: "ask", missing: "value" });
    expect(none.chooseQuantity).toBeUndefined();
    const rate = (await speak(a, id, "Raju General Store mein Colgate ka rate kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(rate.chooseQuantity).toBeUndefined();
    const added = (await speak(a, id, "Raju General Store mein Vim Bar add kar do")) as Extract<ActionOutcome, { status: "ask" }>;
    expect(added.chooseQuantity).toBeUndefined();
  });

  describe("Retailers: a settled quantity saves at once; anything else still asks (D-097, D-099)", () => {
    const say = async (a: Api, id: string, words: string, context?: object) => {
      const t = await a.transcribe({ audio: textAsWav(words), batchId: id });
      return a.interpretCommand(id, { transcriptionId: t.id, directApply: true, confirmFirst: true, context });
    };

    const tap = (a: Api, id: string, carry: object, value: string) => a.interpretCommand(id, { text: value, directApply: true, confirmFirst: true, context: { carry, chosenValue: value, tapped: true } });
    const ask = (a: Api, id: string) => a.interpretCommand(id, { text: "Colgate ki quantity 22 kar do", directApply: true, confirmFirst: true });
    const answer = (a: Api, id: string, clarificationId: string, candidateId: string) => a.resolveClarification(id, clarificationId, candidateId, { prefill: true, applyResolved: true });
    const changed = (before: unknown[][], after: unknown[][]) => after.filter((row, n) => JSON.stringify(row) !== JSON.stringify(before[n])).map((row) => [row[0], row[1]]);
    const saves = async (a: Api, id: string) => (await a.audit(id)).filter((e) => e.action === "set_row_field").length;

    it("a clear product and quantity saves at once, audited, with the success reply", async () => {
      const { a, id } = await setup();
      const o = await say(a, id, "Raju General Store mein Colgate ki quantity 32 kar do");
      if (o.status !== "applied") throw new Error(o.status);
      expect(o.reply?.spoken).toBe("Ho gaya, bhaiya. Colgate 100g ki quantity update kar di hai. Aur kuch change karna hai?");
      expect(await qty(a, id, "Colgate 100g")).toBe(32);
      expect(await saves(a, id)).toBe(1);
      expect((await a.openProposals(id)).proposals).toEqual([]);
    });

    it("a unit said in Hinglish becomes a change that asks first; nothing is saved before it (D-105)", async () => {
      const { a, id } = await setup();
      const before = await lines(a, id);
      const o = await say(a, id, "Raju General Store mein Colgate ka unit box kar do");
      if (o.status !== "proposal_created") throw new Error(`${o.status}: ${"message" in o ? o.message : ""}`);
      expect(o.proposal.action).toMatchObject({ field: "unit", new_value: "box" });
      expect(await lines(a, id)).toEqual(before);
      expect(await saves(a, id)).toBe(0);
    });

    it.each([[0], [1]])("the same product at two retailers: choice %i saves that row at once, and nothing before it", async (i) => {
      const { a, id } = await setup(TWO_COLGATES);
      const before = await lines(a, id);
      const o = await ask(a, id);
      if (o.status !== "clarification_required") throw new Error(o.status);
      expect(o.candidates).toHaveLength(2);
      for (const c of o.candidates) expect(c.label).toMatch(/^Colgate .* — \S/); // product and retailer, both named
      expect(await lines(a, id)).toEqual(before);
      const chosen = o.candidates[i];
      const answered = await answer(a, id, o.clarificationId!, chosen.id);
      if (answered.status !== "applied") throw new Error(answered.status);
      expect(answered.reply?.spoken).toMatch(/^Ho gaya, bhaiya\. Colgate .* ki quantity update kar di hai\. Aur kuch change karna hai\?$/);
      expect(answered.view.batch.revision).toBe((await a.view(id)).batch.revision);
      expect(changed(before, await lines(a, id))).toEqual([[chosen.id, 22]]);
      expect((await a.openProposals(id)).proposals).toEqual([]);
    });

    it("a doubtful number, tapped or said, saves at once; unclear or another number saves nothing", async () => {
      const { a, id } = await setup();
      const o = (await say(a, id, "Raju General Store mein Colgate 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
      expect(o).toMatchObject({ status: "ask", chooseQuantity: true, options: ["30", "13"] });
      for (const words of ["99 kar do", "pata nahi", "30 ya 13"]) {
        expect((await say(a, id, words, { carry: o.carry, offered: o.options })).status).toBe("ask");
        expect(await qty(a, id, "Colgate 100g")).toBe(24);
      }
      expect((await say(a, id, "tees kar do", { carry: o.carry, offered: o.options })).status).toBe("applied");
      expect(await qty(a, id, "Colgate 100g")).toBe(30);
      const tapped = await tap(a, id, o.carry, "13");
      expect(tapped.status).toBe("applied");
      expect(await qty(a, id, "Colgate 100g")).toBe(13);
    });

    it("a doubtful number and two retailers: both are answered before anything is saved, then it saves at once", async () => {
      const { a, id } = await setup(TWO_COLGATES);
      const before = await lines(a, id);
      const o = (await say(a, id, "Colgate ki quantity 30 kar do")) as Extract<ActionOutcome, { status: "ask" }>;
      expect(o).toMatchObject({ status: "ask", chooseQuantity: true, options: ["30", "13"] });
      const number = await tap(a, id, o.carry, "13");
      if (number.status !== "clarification_required") throw new Error(number.status);
      expect(await lines(a, id)).toEqual(before);
      const line = await answer(a, id, number.clarificationId!, number.candidates[1].id);
      expect(line.status).toBe("applied");
      expect(changed(before, await lines(a, id))).toEqual([[number.candidates[1].id, 13]]);
    });

    it.each(["Gate ka quantity bara kar do", "quantity bara kar do", "Colgate ki quantity bara kar do"])("a new turn with nothing carried over cannot fall on a line by itself: '%s' (D-103)", async (words) => {
      const { a, id } = await setup(TWO_COLGATES);
      const before = await lines(a, id);
      const o = await a.interpretCommand(id, { text: words, directApply: true, confirmFirst: true });
      expect(o.status).not.toBe("applied");
      expect(await lines(a, id)).toEqual(before);
    });

    it("answering twice, or sending the same command again, saves once", async () => {
      const { a, id } = await setup(TWO_COLGATES);
      const o = await ask(a, id);
      if (o.status !== "clarification_required") throw new Error(o.status);
      const first = await answer(a, id, o.clarificationId!, o.candidates[0].id);
      const again = await answer(a, id, o.clarificationId!, o.candidates[0].id);
      if (first.status !== "applied" || again.status !== "applied") throw new Error("expected both applied");
      expect(again.proposal.id).toBe(first.proposal.id);
      expect(await saves(a, id)).toBe(1);
      await expect(answer(a, id, o.clarificationId!, o.candidates[1].id)).rejects.toMatchObject({ code: "CLARIFICATION_CLOSED" });
      const send = () => a.interpretCommand(id, { text: "Raju General Store mein Colgate ki quantity 41 kar do", requestId: "same-request-1", directApply: true, confirmFirst: true });
      const [one, two] = [await send(), await send()];
      expect([one.status, two.status]).toEqual(["applied", "applied"]);
      expect(await saves(a, id)).toBe(2);
    });

    it("a failed save shows no success, leaves the value, and a retry saves once", async () => {
      const { a, id } = await setup(TWO_COLGATES);
      const before = await lines(a, id);
      const o = await ask(a, id);
      if (o.status !== "clarification_required") throw new Error(o.status);
      const down = vi.spyOn(JsonFileRepository.prototype, "saveBatch").mockRejectedValueOnce(new Error("database unavailable"));
      await expect(answer(a, id, o.clarificationId!, o.candidates[0].id)).rejects.toThrow("database unavailable");
      down.mockRestore();
      expect(await lines(a, id)).toEqual(before);
      expect(await saves(a, id)).toBe(0);
      expect((await answer(a, id, o.clarificationId!, o.candidates[0].id)).status).toBe("applied");
      expect(await saves(a, id)).toBe(1);
    });

    it("a quantity the server refuses is not saved", async () => {
      const { a, id } = await setup();
      const before = await lines(a, id);
      await expect(a.interpretCommand(id, { text: "Raju General Store mein Colgate ki quantity 100001 kar do", directApply: true, confirmFirst: true })).rejects.toBeInstanceOf(ServiceError);
      expect(await lines(a, id)).toEqual(before);
    });

    it("an uncertain command stays uncertain after its question: the answer does not save it", async () => {
      const { a, id } = await setup(TWO_COLGATES);
      const before = await lines(a, id);
      const read = vi.spyOn(RuleBasedInterpreter.prototype, "interpret").mockResolvedValueOnce({ kind: "action", certain: false, action: { action: "update_order_line", product: "Colgate 100g", field: "quantity", new_value: "22", new_status: "present" } } as never);
      const o = await ask(a, id);
      read.mockRestore();
      if (o.status !== "clarification_required") throw new Error(o.status);
      expect(o.message).not.toContain("Check this change");
      const answered = await answer(a, id, o.clarificationId!, o.candidates[0].id);
      expect(answered.status).toBe("proposal_created");
      expect(await lines(a, id)).toEqual(before);
    });

    it("other changes still wait: a removal and an undo", async () => {
      const { a, id } = await setup();
      const gone = await say(a, id, "Raju General Store se Dettol hata do");
      expect(gone.status).toBe("proposal_created");
      if (gone.status === "proposal_created") await a.rejectProposal(id, gone.proposal.id);
    });

    it("a saved change can be undone, and both are in the audit trail", async () => {
      const { a, id } = await setup(TWO_COLGATES);
      const o = await ask(a, id);
      if (o.status !== "clarification_required") throw new Error(o.status);
      const chosen = o.candidates[1].id;
      await answer(a, id, o.clarificationId!, chosen);
      const undo = await a.interpretCommand(id, { text: "undo", directApply: true, confirmFirst: true, context: { tapped: true, lastLanguage: "hinglish" } });
      if (undo.status !== "proposal_created") throw new Error(undo.status);
      expect(undo.reply?.spoken).toBe("Taiyaar hai, bhaiya. Confirm kar dijiye.");
      const done = await a.confirmProposal(id, undo.proposal.id, { lastLanguage: "hinglish" });
      expect(done.reply?.spoken).toBe("Undo ho gaya, bhaiya. Aur kuch change karna hai?"); // the word on the button is not English speech
      expect((await lines(a, id)).find((row) => row[0] === chosen)?.[1]).toBe(24);
      const trail = (await a.audit(id)).map((e) => e.action);
      expect(trail.filter((x) => x === "set_row_field")).toHaveLength(1);
      expect(trail.at(-1)).toBe("restore_field");
    });

    it("without applyResolved (the Voice Assistant page) an answer still only prepares the change", async () => {
      const { a, id } = await setup(TWO_COLGATES);
      const o = await a.interpretCommand(id, { text: "Colgate ki quantity 22 kar do", directApply: true });
      if (o.status !== "clarification_required") throw new Error(o.status);
      const before = await lines(a, id);
      expect((await a.resolveClarification(id, o.clarificationId!, o.candidates[0].id, { prefill: true })).status).toBe("proposal_created");
      expect(await lines(a, id)).toEqual(before);
    });

    it("the Voice Assistant page, which does not send it, still applies a clear change at once", async () => {
      const { a, id } = await setup();
      expect((await speak(a, id, "Raju General Store mein Colgate ki quantity 32 kar do")).status).toBe("applied");
    });
  });

  it("reads an answer without guessing (D-096)", () => {
    expect(matchOffered("32 kar do", ["30", "32"])).toBe("32");
    expect(matchOffered("battees kar do", ["30", "32"])).toBe("32");
    expect(matchOffered("thirty two", ["30", "32"])).toBe("32");
    expect(matchOffered("३२", ["30", "32"])).toBe("32");
    expect(matchOffered("tees", ["30", "13"])).toBe("30");
    expect(matchOffered("thirty two", ["32", "23"])).toBe("32");
    expect(matchOffered("30", ["30", "13"])).toBeNull(); // the doubt itself
    expect(matchOffered("thirty", ["30", "13"])).toBeNull();
    expect(matchOffered("30 nahi 32", ["30", "32"])).toBeNull();
    expect(matchOffered("31", ["30", "32"])).toBeNull();
    expect(matchOffered("", ["30", "32"])).toBeNull();
    expect(matchOffered("100g", ["100", "200"])).toBeNull(); // a size is not an answer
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
    // D-161 (measured: these waited the full 6 s pause): an upload command is complete as said, Hinglish and English.
    ["Ek document upload kar do", true],
    ["Aaj Sharma General Store ka invoice upload karo", true],
    ["Retailer ka document upload karna hai", true],
    ["Kal Verma Kirana Store ka invoice upload karo", true],
    ["Gupta Traders ka bill upload kar do", true],
    ["Upload a document", true],
    ["Upload today's invoice for Sharma General Store", true],
    ["Upload the retailer invoice from my computer", true],
    ["Upload yesterday's invoice for Verma Kirana Store", true],
    ["Please upload the order slip", true],
    // Cut before the request is said: still listening.
    ["Aaj Sharma General Store ka", false],
    ["Sharma General Store ka invoice", false],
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

describe("Hindi number words as Gnani really writes them (live test, 2026-11-07)", () => {
  const values = (text: string) => findNumbers(words(text)).map((n) => n.value);

  it("no spelling belongs to two numbers", () => {
    const all = Object.values(NUMBER_WORDS).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(Object.keys(HINDI_NUMBERS)).toHaveLength(all.length);
  });

  it.each([["batais", 32], ["pachchis", 25], ["battais", 32], ["pacchees", 25], ["chhatis", 36], ["chalees", 40], ["pachchas", 50], ["bayalees", 42], ["unatees", 29]])("reads %s as %i", (word, value) => {
    expect(values(`Colgate ki quantity ${word} kar do`)).toEqual([value]);
  });

  it("the exact sentences Gnani returned now carry their number, with no doubt", () => {
    for (const [text, value] of [["Raju, general store mein Colgate ki quantity batais kar do.", 32], ["Raju, general store mein Colgate ki quantity pachchis kar do.", 25]] as const) {
      const [n] = findNumbers(words(text));
      expect(n).toMatchObject({ value, alternatives: [] });
    }
  });

  it("through the real command path they become the right change", async () => {
    const { a, id } = await setup();
    expect((await speak(a, id, "Raju, general store mein Colgate ki quantity batais kar do.")).status).toBe("applied");
    expect(await qty(a, id, "Colgate 100g")).toBe(32);
    expect((await speak(a, id, "Raju, general store mein Colgate ki quantity pachchis kar do.")).status).toBe("applied");
    expect(await qty(a, id, "Colgate 100g")).toBe(25);
  });

  it("ordinary words are still not numbers", () => {
    for (const word of ["chali", "chalo", "chal", "batao", "bataya", "batai", "satai", "chapati", "pacchi", "batee"]) expect(values(`Colgate ${word} gayi`)).toEqual([]);
  });

  it("the sound-alike numbers gained no new spellings, so their doubt is unchanged", () => {
    for (const n of [7, 13, 17, 30, 60, 70]) expect(NUMBER_WORDS[n].length).toBeLessThanOrEqual(5);
    expect(findNumbers(["tease"])[0]?.alternatives ?? ["13"]).toEqual(["13"]);
  });

  it("a spoken answer to two choices uses the same spellings", () => {
    expect(matchOffered("batais kar do", ["30", "32"])).toBe("32");
    expect(matchOffered("pachchis", ["25", "52"])).toBe("25");
  });
});
