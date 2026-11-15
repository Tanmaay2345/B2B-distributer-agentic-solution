import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { textAsWav } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService, type ActionOutcome } from "../service";
import { GnaniTextToSpeech, GNANI_TTS_URL } from "./gnani-tts";
import { GNANI_REPLY_VOICE, readPunjabiSpelling, REPLY_LANGUAGES, type ReplyLanguage } from "./language";
import { MockSpeechToText, RuleBasedInterpreter } from "./offline";
import { appliedText, askText, completionSpoken, confirmText, declinedText, factsOf, readySpoken, refusalText, workingText, type ChangeFacts } from "./replies";

/**
 * D-082, the whole path: a recording → speech recognition (mock that "hears" the sentence) → language detection →
 * interpretation → execution → reply → the real Gnani text-to-speech adapter against a fake server. Synthetic slip,
 * temporary files, no network.
 */
const f = (value: string | null) => (value === null ? { status: "missing" as const, value: null, raw: null } : { status: "present" as const, value, raw: value });
const row = (name: string, qty: string, unit = "pcs") => ({ product_name: f(name), quantity: f(qty), unit: f(unit), selling_rate: f(null), discount_or_scheme: f(null) });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Annapurna Stores"), delivery_date_or_instructions: f(null), rows: [row("Surf Excel 1kg", "4", "packet"), row("Maggi 70g", "3", "packet")] },
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 100g", "24"), row("Dettol Soap 75g", "1", "box")] },
    { retailer_name: f("Raju Kirana Store"), delivery_date_or_instructions: f(null), rows: [row("Colgate 200g", "6")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kirana-language-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const audioResponse = () => new Response(new Uint8Array([0x49, 0x44, 0x33, 1]), { status: 200, headers: { "content-type": "audio/mpeg" } });
async function setup(fetchFn = vi.fn(async () => audioResponse())) {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    speech: new MockSpeechToText({}, { echo: true }),
    speechOutput: new GnaniTextToSpeech({ apiKey: "fake", fetchFn: fetchFn as unknown as typeof fetch }),
    interpreter: new RuleBasedInterpreter(),
    now: () => new Date("2026-11-05T09:00:00Z"),
  });
  const a = core.forActor({ userId: "anita", orgId: "org-a" });
  const up = await a.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]), originalName: "s.png" });
  const batch = await a.runExtraction(up.id);
  return { a, id: batch.id, fetchFn };
}
type Api = Awaited<ReturnType<typeof setup>>["a"];
const say = async (a: Api, id: string, sentence: string, lastLanguage?: ReplyLanguage) => {
  const t = await a.transcribe({ audio: textAsWav(sentence), batchId: id });
  return a.interpretCommand(id, { transcriptionId: t.id, directApply: true, context: lastLanguage ? { lastLanguage } : undefined });
};
const qty = async (a: Api, id: string, name: string) => {
  const value = (await a.view(id)).batch.review!.rows.find((r) => r.productName.value === name)?.quantity.value;
  return value === undefined || value === null ? null : String(value);
};
const sent = (fetchFn: ReturnType<typeof vi.fn>) => JSON.parse(String((fetchFn.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body));

describe("the full pipeline answers in the language of the command", () => {
  it.each<[string, string, ReplyLanguage, string]>([
    ["English", "Change Colgate quantity to 32 for Raju General Store", "en", "Done! I've updated the quantity of Colgate 100g at Raju General Store from 24 to 32."],
    ["Hindi", "Raju General Store mein Colgate ki quantity battees kar do", "hi", "हो गया! Raju General Store में Colgate 100g की quantity 24 से 32 कर दी है।"],
    ["Punjabi", "Raju General Store vich Colgate di quantity battī kar deo", "pa", "ਹੋ ਗਿਆ! Raju General Store ਵਿੱਚ Colgate 100g ਦੀ quantity 24 ਤੋਂ 32 ਕਰ ਦਿੱਤੀ ਹੈ।"],
    ["Hinglish", "Raju General Store mein Colgate ki quantity 32 kar do", "hinglish", "Ho gaya! Raju General Store mein Colgate 100g ki quantity 24 se 32 kar di hai."],
    ["Hindi-English words", "Raju General Store mein Colgate ki quantity thirty two kar do", "hinglish", "Ho gaya! Raju General Store mein Colgate 100g ki quantity 24 se 32 kar di hai."],
    ["Punjabi-English", "Raju General Store vich Colgate di quantity 32 kar deo", "pa-en", "Ho gaya! Raju General Store vich Colgate 100g di quantity 24 ton 32 kar ditti hai."],
  ])("%s: same change, reply and voice in that language", async (_name, sentence, language, text) => {
    const { a, id, fetchFn } = await setup();
    const o = await say(a, id, sentence);
    expect(o.status).toBe("applied");
    expect(await qty(a, id, "Colgate 100g")).toBe("32");
    expect(o.language).toMatchObject({ language, reply: language, transcript: sentence });
    expect(o.reply).toMatchObject({ text, language, speech: GNANI_REPLY_VOICE[language] });
    // Spoken by Gnani in that language, with the text exactly as shown.
    const spoken = await a.speak(o.reply!.text, o.reply!.language);
    expect(spoken.fallback).toBe(false);
    // Where the time went, measured per part (numbers only), for the Server-Timing header.
    expect(spoken.timings).toEqual({ quotaMs: expect.any(Number), providerMs: expect.any(Number), settleMs: expect.any(Number) });
    expect((fetchFn.mock.calls.at(-1) as unknown as [string])[0]).toBe(GNANI_TTS_URL);
    expect(sent(fetchFn)).toMatchObject({ text, language: GNANI_REPLY_VOICE[language].language, voice: GNANI_REPLY_VOICE[language].voice });
  });

  it("a switch from English to Punjabi follows the latest command; a bare value keeps the language", async () => {
    const { a, id } = await setup();
    const first = await say(a, id, "Change Colgate quantity to 32 for Raju General Store");
    expect(first.reply?.language).toBe("en");
    const second = await say(a, id, "Annapurna Stores vich Surf Excel di quantity 10 kar deo", first.reply!.language);
    expect(second.reply).toMatchObject({ language: "pa-en", text: "Ho gaya! Annapurna Stores vich Surf Excel 1kg di quantity 4 ton 10 kar ditti hai." });
    const third = await say(a, id, "Dettol 5", second.reply!.language);
    expect(third.language).toMatchObject({ language: "pa-en", source: "previous" });
  });

  it("numbers and English product names do not turn Punjabi or Hindi grammar into English", async () => {
    const { a, id } = await setup();
    const add = await say(a, id, "Annapurna Stores vich Maggi 70g de five packet add kar deo");
    if (add.status !== "applied") throw new Error(add.status);
    expect(add.language?.language).toBe("pa-en");
    // The reply names what is stored, and the number and unit as understood.
    if (add.proposal.action.action !== "add_order_line") throw new Error(add.proposal.action.action);
    expect(add.reply?.text).toBe(`Ho gaya! Annapurna Stores vich ${add.proposal.action.product_name} de 5 packet add kar ditte ne.`);
  });

  it("a tapped button keeps the conversation's language: its word is not speech (D-094)", async () => {
    const { a, id } = await setup();
    await say(a, id, "Raju General Store vich Colgate di quantity 32 kar deo");
    const undone = await a.interpretCommand(id, { text: "undo", directApply: true, context: { lastLanguage: "pa-en", tapped: true } });
    expect(undone.language).toMatchObject({ reply: "pa-en", source: "previous" });
    expect(undone.reply?.spoken).toBe("Undo ho gaya ji. Hor kuch change karna hai?");
  });

  it.each<[string, ReplyLanguage, string]>([
    ["Change Colgate quantity to 32 for Raju General Store", "en", "Done. Colgate 100g quantity updated. Anything else to change?"],
    ["Raju General Store mein Colgate ki quantity battees kar do", "hi", "हो गया, भैया। Colgate 100g की quantity update कर दी है। और कुछ change करना है?"],
    ["Raju General Store mein Colgate ki quantity 32 kar do", "hinglish", "Ho gaya, bhaiya. Colgate 100g ki quantity update kar di hai. Aur kuch change karna hai?"],
    ["Raju General Store vich Colgate di quantity battī kar deo", "pa", "ਹੋ ਗਿਆ ਜੀ। Colgate 100g ਦੀ quantity update ਕਰ ਦਿੱਤੀ ਹੈ। ਹੋਰ ਕੁਝ change ਕਰਨਾ ਹੈ?"],
    ["Raju General Store vich Colgate di quantity 32 kar deo", "pa-en", "Ho gaya ji. Colgate 100g di quantity update kar ditti hai. Hor kuch change karna hai?"],
  ])("once saved, the spoken reply closes the turn in the language of the command: %s (D-100)", async (sentence, language, spoken) => {
    const { a, id } = await setup();
    const o = await say(a, id, sentence);
    expect(o.status).toBe("applied");
    expect(o.reply).toMatchObject({ language, spoken });
  });

  it("a change waiting for confirmation is never spoken as done, in any language (D-094)", async () => {
    for (const l of REPLY_LANGUAGES) expect(readySpoken(l)).not.toMatch(/done|ho gaya|हो गया|ਹੋ ਗਿਆ|ho gia/i);
    const { a, id } = await setup();
    const o = await say(a, id, "Raju General Store vich Colgate nu hata deo");
    expect(o.status).toBe("proposal_created");
    expect(o.reply?.spoken).toBe(readySpoken(o.reply!.language));
  });

  it("the words of completion exist in every language: Hindi and Punjabi in their own scripts (D-094)", () => {
    const facts = { kind: "update", product: "Colgate", retailer: "Raju", toRetailer: null, field: "quantity", before: "24", after: "32" } as const;
    expect(REPLY_LANGUAGES.map((l) => completionSpoken(l, facts))).toEqual([
      "Done. Colgate quantity updated. Anything else to change?",
      "हो गया, भैया। Colgate की quantity update कर दी है। और कुछ change करना है?",
      "Ho gaya, bhaiya. Colgate ki quantity update kar di hai. Aur kuch change karna hai?",
      "ਹੋ ਗਿਆ ਜੀ। Colgate ਦੀ quantity update ਕਰ ਦਿੱਤੀ ਹੈ। ਹੋਰ ਕੁਝ change ਕਰਨਾ ਹੈ?",
      "Ho gaya ji. Colgate di quantity update kar ditti hai. Hor kuch change karna hai?",
    ]);
  });


  it("language never changes the result: the same command in each language applies the same value and audit", async () => {
    const results: { status: string; value: string | null; audit: string[] }[] = [];
    for (const sentence of ["Change Colgate quantity to 32 for Raju General Store", "Raju General Store mein Colgate ki quantity 32 kar do", "Raju General Store vich Colgate di quantity 32 kar deo"]) {
      await rm(dir, { recursive: true, force: true });
      dir = await mkdtemp(path.join(tmpdir(), "kirana-language-"));
      const { a, id } = await setup();
      const o = await say(a, id, sentence);
      results.push({ status: o.status, value: await qty(a, id, "Colgate 100g"), audit: (await a.audit(id)).map((e) => `${e.actor.via}:${e.action}`) });
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it("the same requestId replays in the same language and applies once", async () => {
    const { a, id } = await setup();
    const t = await a.transcribe({ audio: textAsWav("Raju General Store vich Colgate di quantity 32 kar deo"), batchId: id });
    const one = await a.interpretCommand(id, { transcriptionId: t.id, requestId: "req-language-001", directApply: true });
    const two = await a.interpretCommand(id, { transcriptionId: t.id, requestId: "req-language-001", directApply: true });
    expect(two.reply?.language).toBe(one.reply?.language);
    expect((await a.audit(id)).filter((e) => e.action === "proposal_applied" || e.action === "change_applied").length).toBeLessThanOrEqual(1);
    expect(await qty(a, id, "Colgate 100g")).toBe("32");
  });
});

describe("Punjabi as Gnani wrote it on Production (live test 2026-11-05)", () => {
  it("'which' is 'vich', 'the quantity' is 'di quantity', 'card deo' is 'kar deo': the right change, in Punjabi", async () => {
    const { a, id } = await setup();
    const o = await say(a, id, "Raju General Store, which Dettol, the quantity tin card deo.");
    expect(o).toMatchObject({ status: "applied", language: { language: "pa", transcript: "Raju General Store, which Dettol, the quantity tin card deo." } });
    expect(o.reply?.text).toBe("ਹੋ ਗਿਆ! Raju General Store ਵਿੱਚ Dettol Soap 75g ਦੀ quantity 1 ਤੋਂ 3 ਕਰ ਦਿੱਤੀ ਹੈ।");
    expect(await qty(a, id, "Dettol Soap 75g")).toBe("3");
  });

  it("'satkar deo' is a number and a verb; a product heard wrongly is never guessed at", async () => {
    const { a, id } = await setup();
    const o = await say(a, id, "Annapurna Stores, which serve Excel D quantity satkar deo.");
    expect(o.language?.language).toMatch(/^pa/);
    expect(["applied", "ask", "proposal_created"]).toContain(o.status);
    if (o.status === "applied") expect(await qty(a, id, "Surf Excel 1kg")).toBe("7");
    else expect(await qty(a, id, "Surf Excel 1kg")).toBe("4");
    expect(await qty(a, id, "Colgate 100g")).toBe("24");
  });

  it("English and Hindi are never rewritten", () => {
    for (const text of ["Which product needs review?", "Show which items are missing", "Change the quantity of Colgate to 5", "Raju mein which kar do", "Card do"]) expect(readPunjabiSpelling(text)).toBe(text);
    expect(readPunjabiSpelling("Which store vich kar deo")).toBe("Which store vich kar deo");
  });
});

describe("every kind of answer is in the user's language", () => {
  const expectUnchanged = async (a: Api, id: string) => expect(await qty(a, id, "Colgate 100g")).toBe("24");

  it("a missing number is asked in Hindi, Punjabi and English, and nothing is applied", async () => {
    const { a, id } = await setup();
    expect((await say(a, id, "Raju General Store mein Colgate ki quantity 24 se")).reply?.text).toMatch(/^Colgate 100g की quantity कितनी करनी है\?|kitni karni hai/);
    const pa = await say(a, id, "Raju General Store vich Colgate di quantity kar deo");
    expect(pa.status).toBe("ask");
    expect(pa.reply?.text).toMatch(/ਕਿੰਨੀ ਕਰਨੀ ਹੈ/);
    await expectUnchanged(a, id);
  });

  it("an ambiguous retailer is a clarification in the speaker's language, with the names as stored", async () => {
    const { a, id } = await setup();
    const o = await say(a, id, "Raju vich Colgate di quantity 32 kar deo");
    expect(["clarification_required", "ask"]).toContain(o.status);
    expect(o.reply?.language).toBe(o.language?.reply);
    expect(o.language?.reply).toMatch(/^pa/);
    expect(o.reply?.text).not.toMatch(/Which|Please|What should/);
    await expectUnchanged(a, id);
  });

  it("a retailer that is not on the document is said in the speaker's language", async () => {
    const { a, id } = await setup();
    const o = (await say(a, id, "Change Colgate quantity to 32 for Sharma Traders")) as ActionOutcome;
    expect(o.language?.reply).toBe("en");
    await expectUnchanged(a, id);
  });

  it.each<[string, ReplyLanguage, RegExp]>([
    ["saari quantity update kar do", "hinglish", /Ek saath saari lines badalna supported nahi hai/],
    ["Create an invoice for Raju General Store", "en", /Invoices, payments and posting are not handled here\. Nothing was changed\./],
    ["Raju General Store da payment post kar deo", "pa", /Invoice, payment ਅਤੇ posting ਇੱਥੇ ਨਹੀਂ ਹੁੰਦੇ/],
  ])("a refused command %j is refused in that language", async (sentence, language, words) => {
    const { a, id } = await setup();
    const o = await say(a, id, sentence, language);
    expect(o.status).toBe("unsupported");
    expect(o.reply).toMatchObject({ language });
    expect(o.reply?.text).toMatch(words);
    await expectUnchanged(a, id);
  });

  it("removing a line asks first; confirming and declining answer in the language of the command", async () => {
    const { a, id } = await setup();
    const asked = await say(a, id, "Raju General Store vich Dettol hata do ji kar deo");
    if (asked.status !== "proposal_created") throw new Error(asked.status);
    expect(asked.reply?.text).toContain("Dettol Soap 75g");
    expect(asked.reply?.text).toMatch(/confirm/);
    const declined = await a.rejectProposal(id, asked.proposal.id);
    expect(declined.reply?.language).toBe(asked.reply?.language);
    expect(await qty(a, id, "Dettol Soap 75g")).toBe("1");
    const again = await say(a, id, "Raju General Store vich Dettol hata do ji kar deo");
    if (again.status !== "proposal_created") throw new Error(again.status);
    const done = await a.confirmProposal(id, again.proposal.id);
    expect(done.reply?.text).toContain("Dettol Soap 75g");
    expect(done.reply?.text).toContain("Raju General Store");
    expect(await qty(a, id, "Dettol Soap 75g")).toBeNull();
  });

  it("moving a line names both retailers as stored, in the language of the command", async () => {
    const { a, id } = await setup();
    const asked = await say(a, id, "Maggi 70g ko Annapurna Stores se Raju General Store mein move kar do");
    if (asked.status !== "proposal_created") throw new Error(asked.status);
    expect(asked.reply?.text).toBe("Maggi 70g ko Annapurna Stores se Raju General Store mein move kar dein? Aap confirm karenge tabhi change hoga.");
    const done = await a.confirmProposal(id, asked.proposal.id);
    expect(done.reply?.text).toBe("Ho gaya! Maggi 70g ko Annapurna Stores se Raju General Store mein move kar diya hai.");
  });

  it("undo answers in the language it was asked in", async () => {
    const { a, id } = await setup();
    await say(a, id, "Raju General Store mein Colgate ki quantity 32 kar do");
    const o = await say(a, id, "Pichla change undo kar do");
    expect(o.status).toBe("applied");
    expect(o.reply?.text).toMatch(/^Ho gaya! Pichla change undo kar diya hai/);
    expect(await qty(a, id, "Colgate 100g")).toBe("24");
  });
});

describe("Gnani text-to-speech by language", () => {
  const fail400 = () => new Response("{}", { status: 400 });

  it("a refused language voice falls back once to Gnani's documented auto, and says so", async () => {
    const fetchFn = vi.fn<() => Promise<Response>>().mockResolvedValueOnce(fail400()).mockResolvedValueOnce(audioResponse());
    const tts = new GnaniTextToSpeech({ apiKey: "fake", fetchFn: fetchFn as unknown as typeof fetch });
    const out = await tts.synthesize({ text: "ਹੋ ਗਿਆ!", language: "pa" });
    expect(out).toMatchObject({ fallback: true, spokenAs: { language: "auto", voice: "Nalini" } });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("the fallback is refused too: the failure reaches the caller; nothing is presented as spoken", async () => {
    const fetchFn = vi.fn(async () => fail400());
    const tts = new GnaniTextToSpeech({ apiKey: "fake", fetchFn: fetchFn as unknown as typeof fetch });
    await expect(tts.synthesize({ text: "x", language: "pa" })).rejects.toMatchObject({ code: "FAILED" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("Hinglish keeps the configured voice and is not retried; auth and rate limits are never retried", async () => {
    const refused = vi.fn(async () => fail400());
    await expect(new GnaniTextToSpeech({ apiKey: "fake", fetchFn: refused as unknown as typeof fetch }).synthesize({ text: "x", language: "hinglish" })).rejects.toMatchObject({ code: "FAILED" });
    expect(refused).toHaveBeenCalledTimes(1);
    const busy = vi.fn(async () => new Response("{}", { status: 429 }));
    await expect(new GnaniTextToSpeech({ apiKey: "fake", fetchFn: busy as unknown as typeof fetch }).synthesize({ text: "x", language: "pa" })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(busy).toHaveBeenCalledTimes(1);
  });

  it("through the service: the speech failure is a safe error; the reply text is already with the user", async () => {
    const { a, id } = await setup(vi.fn(async () => new Response("{}", { status: 503 })));
    const o = await say(a, id, "Raju General Store vich Colgate di quantity 32 kar deo");
    expect(o.reply?.text).toMatch(/^Ho gaya!/);
    await expect(a.speak(o.reply!.text, o.reply!.language)).rejects.toMatchObject({ code: "SPEECH_FAILED" });
  });
});

describe("reply wording: natural, consistent, and every name, number and unit exactly as stored", () => {
  const LANGS: ReplyLanguage[] = ["en", "hi", "hinglish", "pa", "pa-en"];
  const update: ChangeFacts = { kind: "update", product: "Hide & Seek 120g", retailer: "Shri Laxmi Provision (Main)", toRetailer: null, field: "quantity", before: "1,200", after: "1,500" };
  const add: ChangeFacts = { kind: "add", product: "Maggi 70g", retailer: "Raju General Store", toRetailer: null, field: "quantity", before: null, after: "5", quantity: "5", unit: "packet" };
  const remove: ChangeFacts = { kind: "remove", product: "Dettol Soap 75g", retailer: "Raju General Store", toRetailer: null, field: undefined, before: null, after: null };
  const move: ChangeFacts = { kind: "move", product: "Good Day 100g", retailer: "Annapurna Stores", toRetailer: "Raju General Store", field: undefined, before: null, after: null };
  const undo: ChangeFacts = { kind: "undo", product: "Colgate 100g", retailer: null, toRetailer: null, field: "quantity", before: "32", after: "24" };

  it.each(LANGS)("%s: names, quantities and units are never translated or changed", (l) => {
    for (const text of [appliedText(l, update), confirmText(l, update), workingText(l, update)]) {
      for (const exact of ["Hide & Seek 120g", "Shri Laxmi Provision (Main)", "1,200", "1,500"]) expect(text).toContain(exact);
    }
    for (const text of [appliedText(l, add), confirmText(l, add), workingText(l, add)]) {
      for (const exact of ["Maggi 70g", "Raju General Store", "5 packet"]) expect(text).toContain(exact);
    }
    for (const exact of ["Good Day 100g", "Annapurna Stores", "Raju General Store"]) expect(appliedText(l, move)).toContain(exact);
    expect(appliedText(l, undo)).toContain("24");
  });

  it("the words said while saving are a proper sentence in each language", () => {
    expect(workingText("en", update)).toBe("Okay — updating the quantity of Hide & Seek 120g at Shri Laxmi Provision (Main) from 1,200 to 1,500…");
    expect(workingText("hi", update)).toBe("ठीक है — Shri Laxmi Provision (Main) में Hide & Seek 120g की quantity 1,200 से 1,500 कर रहे हैं…");
    expect(workingText("hinglish", update)).toBe("Theek hai — Shri Laxmi Provision (Main) mein Hide & Seek 120g ki quantity 1,200 se 1,500 kar rahe hain…");
    expect(workingText("pa", update)).toBe("ਠੀਕ ਹੈ — Shri Laxmi Provision (Main) ਵਿੱਚ Hide & Seek 120g ਦੀ quantity 1,200 ਤੋਂ 1,500 ਕਰ ਰਹੇ ਹਾਂ…");
    expect(workingText("pa-en", update)).toBe("Theek hai — Shri Laxmi Provision (Main) vich Hide & Seek 120g di quantity 1,200 ton 1,500 kar rahe haan…");
    expect(workingText("hinglish", remove)).toBe("Theek hai — Dettol Soap 75g ko Raju General Store se hata rahe hain…");
    expect(workingText("pa", remove)).toBe("ਠੀਕ ਹੈ — Dettol Soap 75g ਨੂੰ Raju General Store ਤੋਂ ਹਟਾ ਰਹੇ ਹਾਂ…");
    expect(workingText("hi", add)).toBe("ठीक है — Raju General Store में Maggi 70g के 5 packet जोड़ रहे हैं…");
    expect(workingText("pa-en", undo)).toBe("Theek hai — pichhla change undo kar rahe haan…");
  });

  it("Hindi and Punjabi replies are in their own script, the mixed ones in Latin letters", () => {
    for (const r of [appliedText("hi", update), askText("hi", { missing: "retailer" }), refusalText("hi", "x"), declinedText("hi")]) expect(r).toMatch(/[ऀ-ॿ]/);
    for (const r of [appliedText("pa", update), askText("pa", { missing: "retailer" }), refusalText("pa", "x"), declinedText("pa")]) expect(r).toMatch(/[਀-੿]/);
    for (const l of ["en", "hinglish", "pa-en"] as const) for (const r of [appliedText(l, update), askText(l, { missing: "retailer" }), declinedText(l)]) expect(r).not.toMatch(/[ऀ-ॿ਀-੿]/);
  });

  it("the verb agrees with the field: rate is masculine, quantity feminine", () => {
    const rate = { ...update, field: "rate" };
    expect(appliedText("hinglish", rate)).toContain("ka rate 1,200 se 1,500 kar diya hai.");
    expect(appliedText("pa-en", rate)).toContain("da rate 1,200 ton 1,500 kar ditta hai.");
    expect(askText("hinglish", { missing: "value", field: "selling_rate", product: "Colgate 100g" })).toBe("Colgate 100g ka rate kitna karna hai? Bas number boliye.");
  });

  it("a retailer's own details are not described as a product; an unknown field is not called a quantity", () => {
    const retailer: ChangeFacts = { kind: "retailer", product: null, retailer: "Raju General Store", toRetailer: null, field: "retailerName", before: "Raju General Store", after: "Raju Stores" };
    expect(appliedText("hinglish", retailer)).toBe("Ho gaya! Retailer ka naam Raju General Store se Raju Stores kar diya hai.");
    expect(appliedText("en", { ...update, field: "somethingNew" })).toContain("the details of");
  });

  it("factsOf reads the resolved line, not the words said", async () => {
    const { a, id } = await setup();
    const before = (await a.view(id)).batch.review!;
    const o = await say(a, id, "Raju General Store mein Colgate ki quantity 32 kar do");
    if (o.status !== "applied") throw new Error(o.status);
    expect(factsOf(o.proposal, before)).toMatchObject({ kind: "update", product: "Colgate 100g", retailer: "Raju General Store", before: "24", after: "32" });
  });
});
