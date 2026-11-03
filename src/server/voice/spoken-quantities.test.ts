import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, ServiceError, type ActionOutcome } from "../service";
import { soundAlikeNumbers } from "./number-doubt";
import { MockSpeechToText, RuleBasedInterpreter, normaliseSpokenNumbers } from "./offline";

/**
 * D-068: spoken quantities in English, Hindi, Punjabi and mixed speech, as Gnani returns them (digits, words,
 * hyphens, Devanagari or Gurmukhi digits). Each is read to exactly one number or refused; a number that sounds
 * like another ("34" / "thirty for", "fourteen" / "forty", "saat" / "saath") names both, and only the number the
 * employee types is applied. Synthetic data, temporary files, no network.
 */
const rules = new RuleBasedInterpreter();
const RETAILERS = ["Raju General Store", "Annapurna Stores"];
const read = async (text: string) => {
  const r = await rules.interpret(text, { retailers: RETAILERS } as never);
  if (r.kind !== "action") return { refused: r.kind === "unsupported" ? r.reason : r.kind };
  const a = r.action as { new_value?: string; quantity?: string };
  return { value: a.new_value ?? a.quantity, alternatives: r.alternatives ?? [] };
};

describe("English quantities", () => {
  it.each([
    ["Change Colgate quantity to 30 for Raju General Store", "30"],
    ["change colgate quantity to thirty for raju general store", "30"],
    ["change colgate quantity to thirty four for raju general store", "34"],
    ["change colgate quantity to thirty-four for raju general store", "34"],
    ["change colgate quantity to one hundred and twenty for raju general store", "120"],
    ["Set the quantity of Colgate to 1,000 for Raju General Store.", "1,000"],
    ["change colgate quantity to fourteen for raju general store", "14"],
  ])("%s → %s", async (text, value) => {
    expect((await read(text)).value).toBe(value);
  });

  it('"34 Raju" with no "for" offers 30 (Gnani Stage B); with "for" it does not', async () => {
    expect(await read("change colgate quantity to 34 raju general store")).toEqual({ value: "34", alternatives: ["30"] });
    expect(await read("change colgate quantity to 34 for raju general store")).toEqual({ value: "34", alternatives: [] });
  });

  it("two numbers, or no number, are refused instead of guessed", async () => {
    expect((await read("change colgate quantity to thirty forty for raju general store")).refused).toMatch(/more than one number/);
    expect((await read("change colgate quantity to some for raju general store")).refused).toMatch(/did not hear a number/);
  });

  it("teens and tens are sound-alikes; other numbers are not", () => {
    expect(soundAlikeNumbers("13")).toEqual(["30"]);
    expect(soundAlikeNumbers("40")).toEqual(["14"]);
    expect(soundAlikeNumbers("90")).toEqual(["19"]);
    expect(soundAlikeNumbers("34")).toEqual([]);
    expect(soundAlikeNumbers("12")).toEqual([]);
    expect(soundAlikeNumbers("100")).toEqual([]);
    expect(soundAlikeNumbers("2.5")).toEqual([]);
  });
});

describe("Hindi quantities (romanised, as Gnani en-IN writes them)", () => {
  it.each([
    ["Raju General Store ke liye Colgate quantity tees kar do", "30"],
    ["Raju General Store ke liye Colgate quantity chautees kar do", "34"],
    ["Raju General Store ke liye Colgate quantity pachees kar do", "25"],
    ["Raju General Store ke liye Colgate quantity chaalis kar do", "40"],
    ["Raju General Store ke liye Colgate quantity sau kar do", "100"],
    ["Raju General Store ke liye Colgate quantity 30 kar do", "30"],
    ["Colgate quantity barah kar do", "12"],
  ])("%s → %s", async (text, value) => {
    expect((await read(text)).value).toBe(value);
  });

  it("the Hindi word is shown with the number it was read as", async () => {
    const r = await rules.interpret("Raju General Store ke liye Colgate quantity tees kar do", { retailers: RETAILERS } as never);
    expect(r.kind === "action" && r.notes).toContain('"tees" was read as 30.');
  });

  it('"saat" (7) and "saath" (60) name each other', async () => {
    expect(await read("Raju General Store ke liye Colgate quantity saat kar do")).toEqual({ value: "7", alternatives: ["60"] });
    expect(await read("Raju General Store ke liye Colgate quantity saath kar do")).toEqual({ value: "60", alternatives: ["7"] });
  });

  it("an unknown number word is refused, never guessed", async () => {
    expect((await read("Raju General Store ke liye Colgate quantity bahut saare kar do")).refused).toMatch(/No clear quantity/);
  });
});

describe("Punjabi quantities (romanised)", () => {
  it.each([
    ["Raju General Store lai Colgate quantity tih kar do", "30"],
    ["Raju General Store lai Colgate quantity vih kar do", "20"],
    ["Raju General Store lai Colgate quantity panjah kar do", "50"],
    ["Raju General Store lai Colgate quantity chaali kar do", "40"],
    ["Raju General Store lai Colgate quantity pachchi kar do", "25"],
    ["Raju General Store lai Colgate de 5 dabbe add kar do", "5"],
  ])("%s → %s", async (text, value) => {
    expect((await read(text)).value).toBe(value);
  });

  it('"satt" (7) and "sattar" (70) name each other', async () => {
    expect(await read("Raju General Store lai Colgate quantity satt kar do")).toEqual({ value: "7", alternatives: ["70"] });
  });
});

describe("mixed-language quantities", () => {
  it.each([
    ["Raju General Store ke liye Colgate quantity thirty four kar do", "34"],
    ["Raju General Store ke liye Colgate quantity thirty-four kar do", "34"],
    ["Raju General Store lai Colgate quantity forty kar do", "40"],
    ["Raju General Store ke liye Colgate quantity ३० kar do", "30"],
    ["Raju General Store lai Colgate quantity ੩੦ kar do", "30"],
    ["change colgate quantity to ३४ for raju general store", "34"],
  ])("%s → %s", async (text, value) => {
    expect((await read(text)).value).toBe(value);
  });

  it("only digits and hyphenated number words are normalised; letters in any script are untouched", () => {
    expect(normaliseSpokenNumbers("मात्रा ३० कर दो")).toBe("मात्रा 30 कर दो");
    expect(normaliseSpokenNumbers("ਮਾਤਰਾ ੪੫")).toBe("ਮਾਤਰਾ 45");
    expect(normaliseSpokenNumbers("ninety-nine Hide-and-Seek")).toBe("ninety nine Hide-and-Seek");
  });

  it("a whole command in Devanagari or Gurmukhi is not guessed: it is refused with a reason", async () => {
    expect((await read("राजू जनरल स्टोर के लिए कोलगेट तीस कर दो")).refused).toBeTruthy();
    expect((await read("ਰਾਜੂ ਜਨਰਲ ਸਟੋਰ ਲਈ ਕੋਲਗੇਟ ਤੀਹ ਕਰ ਦਿਓ")).refused).toBeTruthy();
  });
});

// Through the service, as a spoken command: the question names the sound-alikes, and only the typed number applies.
const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string) => ({ product_name: f(name), quantity: f(qty), unit: f("pcs"), selling_rate: f(null), discount_or_scheme: f(null) });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Surf Excel 1kg", "4")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "spoken-qty-"));
});
afterEach(async () => rm(dir, { recursive: true, force: true }));
async function setup() {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    speech: new MockSpeechToText({}, { echo: true }),
    interpreter: new RuleBasedInterpreter(),
  });
  const a = core.forActor({ userId: "anita", orgId: "org-a" });
  const batch = await a.runExtraction((await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5]), originalName: "s.png" })).id);
  const say = async (sentence: string) => a.interpretCommand(batch.id, { transcriptionId: (await a.transcribe({ audio: textAsWav(sentence), batchId: batch.id })).id });
  const qty = async () => (await a.view(batch.id)).batch.review!.rows.find((r) => r.productName.value === "Colgate 100g")!.quantity.value;
  return { a, batch, say, qty };
}
const proposalOf = (o: ActionOutcome) => {
  if (o.status !== "proposal_created") throw new Error(`expected a proposal, got ${o.status}`);
  return o.proposal;
};
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof ServiceError ? e.code : Promise.reject(e)));

describe("service: an ambiguous spoken quantity is asked about, never chosen", () => {
  it('"34 Raju": asks "34 or 30?"; neither Apply nor 30 applies it; nothing changes until the exact number is typed', async () => {
    const { a, batch, say, qty } = await setup();
    const p = proposalOf(await say("change colgate quantity to 34 raju general store"));
    expect(p.valueCheck).toMatchObject({ value: "34", mustRetype: true, alternatives: ["30"] });
    expect(p.reasons[0]).toBe("Did you mean 34 or 30? Speech recognition can confuse these numbers. Type the exact quantity to apply it.");
    expect(await code(a.confirmProposal(batch.id, p.id))).toBe("CONFIRMATION_REQUIRED");
    expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: "30" }))).toBe("CONFIRMATION_REQUIRED");
    expect(await qty()).toBe(24);
    // The employee meant 30: correcting creates a new proposal with their number, which applies with 30.
    const fixed = await a.correctProposal(batch.id, p.id, "30");
    const q = proposalOf(fixed);
    expect(q.valueCheck).toMatchObject({ value: "30" });
    expect(q.valueCheck?.alternatives).toBeUndefined(); // the employee's own number is not doubted again
    await a.confirmProposal(batch.id, q.id, { confirmedValue: "30" });
    expect(await qty()).toBe(30);
  });

  it.each([
    ["change colgate quantity to fourteen for raju general store", "14", ["40"]],
    ["Raju General Store ke liye Colgate quantity chaalis kar do", "40", ["14"]],
    ["Raju General Store ke liye Colgate quantity saath kar do", "60", ["7", "16"]],
    ["Raju General Store lai Colgate quantity tih kar do", "30", ["13"]],
  ])("%s → asks about %s and %j", async (sentence, value, alternatives) => {
    const { a, batch, say, qty } = await setup();
    const p = proposalOf(await say(sentence));
    expect(p.valueCheck).toMatchObject({ value, mustRetype: true, alternatives });
    expect(p.reasons[0]).toMatch(new RegExp(`^Did you mean ${[value, ...alternatives].join(" or ")}\\?`));
    for (const other of alternatives) expect(await code(a.confirmProposal(batch.id, p.id, { confirmedValue: other }))).toBe("CONFIRMATION_REQUIRED");
    expect(await qty()).toBe(24);
    await a.confirmProposal(batch.id, p.id, { confirmedValue: value });
    expect(await qty()).toBe(Number(value));
  });

  it("an unambiguous spoken number still has to be typed, but asks no either/or question", async () => {
    const { say } = await setup();
    const p = proposalOf(await say("Raju General Store ke liye Colgate quantity chautees kar do"));
    expect(p.valueCheck).toMatchObject({ value: "34", mustRetype: true });
    expect(p.valueCheck?.alternatives).toBeUndefined();
    expect(p.reasons.join(" ")).not.toMatch(/Did you mean/);
  });

  it("a typed command is not doubted for sound-alikes (nothing was heard)", async () => {
    const { a, batch } = await setup();
    const p = proposalOf(await a.interpretCommand(batch.id, { text: "Change Colgate quantity to 40 for Raju General Store" }));
    expect(p.valueCheck?.alternatives).toBeUndefined();
  });
});
