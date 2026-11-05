import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { createSpeech, createSpeechOutput } from "../container";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService } from "../service";
import { GNANI_STT_URL, GnaniSpeechToText } from "./gnani";
import { GNANI_TTS_URL, GnaniTextToSpeech } from "./gnani-tts";
import { MockTextToSpeech, RuleBasedInterpreter } from "./offline";

/**
 * D-076: the voice agent in Hinglish, Hindi, Punjabi and English. Each spoken shape becomes exactly one action on one
 * retailer's line (proposed, never applied here), a read-only answer, or undo; bulk requests stay refused; "put all
 * products in their retailer tables" is answered with the separate tables and changes nothing. Gnani: opt-in
 * Prisma v3.0 code-switching, and Timbre text-to-speech in Hinglish — documented fields only, fake network only.
 */
const CTX = {
  retailers: ["Annapurna Stores", "Raju General Store", "New Bharat Kirana"],
  products: [
    ["Surf Excel 1kg", "Annapurna Stores"],
    ["Good Day 100g", "Annapurna Stores"],
    ["Colgate 100g", "Raju General Store"],
    ["Dettol Soap 75g", "Raju General Store"],
    ["Aashirvaad Atta 5kg", "New Bharat Kirana"],
  ].map(([name, retailer]) => ({ name, retailer })),
};
const rules = new RuleBasedInterpreter();
const read = (text: string) => rules.interpret(text, CTX);

describe("interpreter: Hinglish / Punjabi / English voice-agent commands", () => {
  it.each([
    ["Raju General Store mein Colgate ki quantity 30 kar do", { action: "update_order_line", retailer: "raju general store", product: "colgate", field: "quantity", new_value: "30" }],
    ["Raju General Store vich Colgate di quantity tees kar do", { action: "update_order_line", retailer: "raju general store", product: "colgate", new_value: "30" }],
    // Exactly as Gnani Prisma v3.0 (hi-IN,en-IN, transliterate) returned it on 2026-11-04, final full stop included.
    ["Raju general store mein Colgate ki quantity tees kar do.", { action: "update_order_line", retailer: "raju general store", product: "colgate", new_value: "30" }],
    // A second Gnani reading of the same recording: a comma inside the name and "tease" for "tees" (2026-11-04).
    ["Raju, general store mein Colgate ki quantity tease kar do.", { action: "update_order_line", retailer: "raju general store", product: "colgate", new_value: "30" }],
    ["Colgate ki quantity 30 kar do", { action: "update_order_line", product: "colgate", new_value: "30" }],
    ["Annapurna Stores mein Good Day ke 2 cases add kar do", { action: "add_order_line", retailer: "annapurna stores", product_name: "good day", quantity: "2", unit: "cases" }],
    ["Annapurna Stores lai Surf Excel de 3 packet add kar do", { action: "add_order_line", retailer: "annapurna stores", product_name: "surf excel", quantity: "3", unit: "packet" }],
    ["Raju General Store se Dettol remove kar do", { action: "remove_order_line", retailer: "raju general store", product: "dettol" }],
    ["Raju general store se Dettol remove kar do.", { action: "remove_order_line", retailer: "raju general store", product: "dettol" }],
    // Two more Gnani readings of the same recording: "cardo" (v3.0) and "card do" (v2.5) for "kar do".
    ["Raju General Stores se Dettol remove cardo.", { action: "remove_order_line", retailer: "raju general stores", product: "dettol" }],
    ["raju general store se detole remove card do", { action: "remove_order_line", retailer: "raju general store", product: "detole" }],
    ["Raju General Store ton Dettol hata do", { action: "remove_order_line", retailer: "raju general store", product: "dettol" }],
    ["Dettol hata do", { action: "remove_order_line", product: "dettol" }],
    ["Good Day ko New Bharat Kirana mein move kar do", { action: "move_order_line", product: "good day", to_retailer: "new bharat kirana" }],
    ["Dettol ko Raju General Store se New Bharat Kirana mein shift kar do", { action: "move_order_line", retailer: "raju general store", product: "dettol", to_retailer: "new bharat kirana" }],
    ["Dettol nu New Bharat Kirana vich paa do", { action: "move_order_line", product: "dettol", to_retailer: "new bharat kirana" }],
    ["change Colgate quantity to 30 for Raju General Store", { action: "update_order_line", retailer: "Raju General Store", new_value: "30" }],
  ])("%s → one proposed action", async (text, action) => {
    expect(await read(text)).toMatchObject({ kind: "action", action });
  });

  it.each(["pichla change undo kar do", "undo karo", "last change wapas lo", "undo the last change"])("%s → undo", async (text) => {
    expect(await read(text)).toEqual({ kind: "undo" });
  });

  it.each(["kya missing hai", "Kya missing hai?", "kaunsi details missing hain", "missing kya hai batao", "show missing information"])("%s → missing information (read-only)", async (text) => {
    expect(await read(text)).toEqual({ kind: "query", query: "missing_info" });
  });

  it.each([
    "Is document ke saare products unke respective retailer tables mein add kar do",
    "Saare products retailer tables mein daal do",
    "sab maal apne retailer ki table mein daal do",
    "put all products in their retailer tables",
  ])("%s → populate (shows the tables; changes nothing)", async (text) => {
    expect(await read(text)).toEqual({ kind: "query", query: "populate" });
  });

  it.each(["saari quantity update kar do", "file mein jitane bhee quantity hai usko update kar do", "sab maal ki quantity update kar do"])("%s → still refused: many lines at once", async (text) => {
    expect(await read(text)).toMatchObject({ kind: "unsupported", reason: expect.stringMatching(/^Changing many lines at once is not supported/) });
  });

  it('"tease" (misheard "tees") is never applied as heard: 30 or 13 must be typed', async () => {
    expect(await read("Raju General Store mein Colgate ki quantity tease kar do")).toMatchObject({ kind: "action", action: { new_value: "30" }, alternatives: ["13"] });
  });

  it("a missing number or product is asked for, never guessed", async () => {
    // D-079: asked as one specific question (the number, or which product), never guessed.
    expect(await read("Raju General Store mein Colgate ki quantity kar do")).toMatchObject({ kind: "ask", missing: "value" });
    expect(await read("Raju General Store mein quantity 30 kar do")).toMatchObject({ kind: "ask", missing: "product", reason: expect.stringMatching(/^Which product/) });
  });
});

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit: string) => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Annapurna Stores"), delivery_date_or_instructions: f("missing"), rows: [row("Surf Excel 1kg", "4", "packet"), row("Good Day 100g", "2", "case")] },
    { retailer_name: f("present", "Raju General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Colgate 100g", "24", "piece"), row("Dettol Soap 75g", "1", "box")] },
  ],
  unassigned_rows: [row("Kurkure 90g", "4", "box")],
  document_notes: [],
};
const A = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);
let dir: string;
let core: BatchService;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hinglish-agent-"));
  core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: new FixtureExtractor(SLIP), interpreter: new RuleBasedInterpreter(), speechOutput: new MockTextToSpeech() });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("service: Hinglish commands on a real document", () => {
  it("'saare products … retailer tables mein add kar do' shows each retailer's own table, lists the unlinked line, changes nothing", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const out = await s.interpretCommand(b.id, { text: "Is document ke saare products unke respective retailer tables mein add kar do" });
    expect(out).toMatchObject({ status: "answer", query: "populate", message: "4 product lines are already in 2 separate retailer tables; nothing was added or merged. 1 line is not tied to a retailer." });
    const table = (out as { table: { retailer: string; lines: { product: string }[] }[] }).table;
    expect(table.map((t) => [t.retailer, t.lines.map((l) => l.product)])).toEqual([
      ["Annapurna Stores", ["Surf Excel 1kg", "Good Day 100g"]],
      ["Raju General Store", ["Colgate 100g", "Dettol Soap 75g"]],
      ["No retailer (needs review)", ["Kurkure 90g"]],
    ]);
    expect((out as { items: { message: string }[] }).items.map((i) => i.message)).toEqual(["Kurkure 90g is not linked to a retailer."]);
    expect((await s.view(b.id)).batch.revision).toBe(b.revision);
  });

  it("each Hinglish change is a proposal on the right retailer's line; nothing changes before confirmation; undo restores it", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const colgate = b.review!.rows.find((r) => r.productName.value === "Colgate 100g")!;
    const out = await s.interpretCommand(b.id, { text: "Raju General Store mein Colgate ki quantity 30 kar do" });
    expect(out.status).toBe("proposal_created");
    const p = (out as { proposal: { id: string; preview: { changes: { target: { id: string } }[] } } }).proposal;
    expect(p.preview.changes[0].target.id).toBe(colgate.id);
    expect((await s.view(b.id)).batch.revision).toBe(b.revision); // proposed, not applied
    await s.confirmProposal(b.id, p.id, { confirmedValue: "30" });
    const after = (await s.view(b.id)).batch.review!;
    expect(after.rows.find((r) => r.id === colgate.id)!.quantity.value).toBe(30);
    expect(after.rows.filter((r) => r.groupId === colgate.groupId).map((r) => r.productName.value)).toEqual(["Colgate 100g", "Dettol Soap 75g"]); // other retailers untouched
    const undo = await s.interpretCommand(b.id, { text: "pichla change undo kar do" });
    expect(undo.status).toBe("proposal_created");
    await s.confirmProposal(b.id, (undo as { proposal: { id: string } }).proposal.id);
    expect((await s.view(b.id)).batch.review!.rows.find((r) => r.id === colgate.id)!.quantity.value).toBe(24);
    const audit = await s.audit(b.id);
    expect(audit.map((e) => e.action)).toEqual(expect.arrayContaining(["proposal_created", "set_row_field", "restore_field"]));
  });

  it("an add goes only into the named retailer's table", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const out = await s.interpretCommand(b.id, { text: "Annapurna Stores mein Maggi ke 5 packet add kar do" });
    await s.confirmProposal(b.id, (out as { proposal: { id: string } }).proposal.id, { confirmedValue: "5" });
    const review = (await s.view(b.id)).batch.review!;
    const annapurna = review.groups.find((g) => g.retailerName.value === "Annapurna Stores")!;
    const maggi = review.rows.find((r) => r.productName.value?.toLowerCase() === "maggi")!;
    expect(maggi.groupId).toBe(annapurna.id);
    expect(review.rows.filter((r) => r.groupId !== annapurna.id).some((r) => r.productName.value?.toLowerCase() === "maggi")).toBe(false);
  });

  it("speaks a reply through the configured speech service; refuses empty or long text", async () => {
    const s = core.forActor(A);
    const out = await s.speak("Maine Colgate 100g ki quantity 24 se 30 kar di hai.");
    expect(out.mimeType).toBe("audio/wav");
    await expect(s.speak("   ")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(s.speak("x".repeat(401))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("without a speech service, speaking is refused so the page uses the browser's voice", async () => {
    const plain = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs2")), repo: new JsonFileRepository(path.join(dir, "db2.json")), extractor: new FixtureExtractor(SLIP) });
    await expect(plain.forActor(A).speak("Namaste")).rejects.toMatchObject({ code: "FEATURE_DISABLED" });
    expect(plain.voiceInfo().speechOutput).toBe("browser");
  });
});

const fakeFetch = (response: Response) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const WAV = { audio: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), mimeType: "audio/wav" as const, language: "en-IN" as const, requestId: "r-1" };

describe("Gnani Prisma v3.0 code-switched recognition (opt-in, documented fields)", () => {
  it("sends model=prisma-v3.0, the language hints and the transliterate format", async () => {
    const fetchFn = fakeFetch(json(200, { success: true, transcript: "Raju general store mein Colgate ki quantity tees kar do.", model: "prisma-v3.0" }));
    const stt = new GnaniSpeechToText({ apiKey: "fake", fetchFn: fetchFn as unknown as typeof fetch, model: "prisma-v3.0", languageHints: "hi-IN,en-IN", format: "transliterate" });
    expect((await stt.transcribe(WAV)).transcript).toBe("Raju general store mein Colgate ki quantity tees kar do.");
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(GNANI_STT_URL);
    const form = init!.body as FormData;
    expect([form.get("model"), form.get("language_code"), form.get("format")]).toEqual(["prisma-v3.0", "hi-IN,en-IN", "transliterate"]);
  });

  it("the default stays Prisma v2.5 with one language (no model field)", async () => {
    const fetchFn = fakeFetch(json(200, { success: true, transcript: "x" }));
    await new GnaniSpeechToText({ apiKey: "fake", fetchFn: fetchFn as unknown as typeof fetch }).transcribe(WAV);
    const form = fetchFn.mock.calls[0][1]!.body as FormData;
    expect([form.get("model"), form.get("language_code"), form.get("format")]).toEqual([null, "en-IN", "transcribe"]);
  });

  it("refuses undocumented combinations instead of sending them", () => {
    expect(() => new GnaniSpeechToText({ apiKey: "k", format: "transliterate" })).toThrow(/needs model prisma-v3.0/);
    expect(() => new GnaniSpeechToText({ apiKey: "k", languageHints: "hi-IN,en-IN" })).toThrow(/need model prisma-v3.0/);
    expect(() => new GnaniSpeechToText({ apiKey: "k", model: "prisma-v3.0", languageHints: "hi-IN,xx-YY" })).toThrow();
    expect(() => new GnaniSpeechToText({ apiKey: "k", model: "prisma-v9" as never })).toThrow(/Unsupported Gnani model/);
  });

  it("the container reads the opt-in variables", () => {
    vi.stubEnv("GNANI_API_KEY", "fake");
    vi.stubEnv("GNANI_STT_MODEL", "prisma-v3.0");
    vi.stubEnv("GNANI_STT_LANGUAGES", "hi-IN,en-IN");
    vi.stubEnv("GNANI_STT_FORMAT", "transliterate");
    expect(createSpeech("gnani").provider).toBe("gnani");
  });
});

describe("Gnani Timbre text-to-speech (documented REST contract)", () => {
  it("sends the reply text as Hinglish (hi-en) with a documented model, voice and audio format; returns the audio", async () => {
    const fetchFn = fakeFetch(new Response(new Uint8Array([0x49, 0x44, 0x33, 1]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const out = await new GnaniTextToSpeech({ apiKey: "fake", fetchFn: fetchFn as unknown as typeof fetch }).synthesize({ text: "Maine document read kar liya hai." });
    expect(out).toEqual({ audio: new Uint8Array([0x49, 0x44, 0x33, 1]), mimeType: "audio/mpeg", spokenAs: { language: "hi-en", voice: "Nalini" }, fallback: false });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(GNANI_TTS_URL);
    expect((init!.headers as Record<string, string>)["X-API-Key-ID"]).toBe("fake");
    expect(JSON.parse(String(init!.body))).toEqual({
      text: "Maine document read kar liya hai.",
      model: "timbre-v2.5",
      voice: "Nalini",
      language: "hi-en",
      speed: 1.0,
      audio_config: { container: "mp3", sample_rate: 24000, num_channels: 1, bitrate: "64k" },
    });
  });

  it("maps failures to safe messages and never sends without a key", async () => {
    await expect(new GnaniTextToSpeech({ apiKey: "" }).synthesize({ text: "x" })).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    for (const [status, code] of [[403, "AUTH"], [429, "RATE_LIMITED"], [400, "FAILED"], [503, "UNAVAILABLE"]] as const) {
      const tts = new GnaniTextToSpeech({ apiKey: "secret-key", fetchFn: fakeFetch(json(status, { message: "no" })) as unknown as typeof fetch });
      const error = await tts.synthesize({ text: "x" }).catch((e) => e);
      expect(error).toMatchObject({ code });
      expect(String(error.message)).not.toContain("secret-key");
    }
  });

  it("spoken replies are off unless TTS_PROVIDER says otherwise", () => {
    expect(createSpeechOutput("disabled")).toBeUndefined();
    expect(createSpeechOutput("mock")?.provider).toBe("mock");
    expect(createSpeechOutput("gnani")?.provider).toBe("gnani");
    expect(() => createSpeechOutput("other")).toThrow(/Unknown TTS_PROVIDER/);
  });
});

describe("regressions from the live tests (2026-11-04)", () => {
  it.each([
    // Gnani's readings of Punjabi/Hindi "atth" (8): the slot is the number, and voice numbers are re-typed (D-052).
    ["New Bharat Kirana vich Aashirvaad atta di quantity at cardo.", "8"],
    ["New Bharat Kirana vich Aashirvaad Atta di quantity aat kar do", "8"],
    ["New Bharat Kirana vich Aashirvaad Atta di quantity ath kar do", "8"],
    ["New Bharat Kirana vich Aashirvaad Atta di quantity atth kar do", "8"],
  ])("%s → quantity %s, never applied unseen", async (text, value) => {
    expect(await read(text)).toMatchObject({ kind: "action", action: { action: "update_order_line", new_value: value } });
  });

  it.each([
    ["New Bharat kirana mein aashirvaad atta ki quantity bara kar do.", "12"],
    ["New Bharat Kirana vich Aashirvaad Atta di quantity panran kar do.", "15"],
    ["New Bharat Kirana mein Aashirvaad atta ki quantity satar kar do.", "70"],
  ])("Gnani spelling %s → %s (re-typed before saving)", async (text, value) => {
    expect(await read(text)).toMatchObject({ kind: "action", action: { new_value: value } });
  });

  it('"punch case" in the number slot of an add is 5 cases', async () => {
    expect(await read("Annapurna Stores layi good day da punch case add kar do.")).toMatchObject({ kind: "action", action: { action: "add_order_line", quantity: "5", unit: "case" } });
  });

  it('"satar" offers 7 as well, so the right one must be typed', async () => {
    expect(await read("New Bharat Kirana mein Aashirvaad atta ki quantity satar kar do")).toMatchObject({ alternatives: ["7"] });
  });

  it('"at" is not read as a number outside the number slot', async () => {
    // Not read as 8 without a field word before it: the number is asked for instead (D-079).
    expect(await read("Annapurna Stores mein Good Day at kar do")).toMatchObject({ kind: "ask", missing: "value" });
  });

  it("voice undo after a removal puts the exact line back (same id, fields and place), after confirmation", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const dettol = b.review!.rows.find((r) => r.productName.value === "Dettol Soap 75g")!;
    const index = b.review!.rows.indexOf(dettol);
    const remove = await s.interpretCommand(b.id, { text: "Raju General Store se Dettol remove kar do" });
    await s.confirmProposal(b.id, (remove as { proposal: { id: string } }).proposal.id);
    expect((await s.view(b.id)).batch.review!.rows.some((r) => r.id === dettol.id)).toBe(false);
    const undo = await s.interpretCommand(b.id, { text: "pichla change undo kar do" });
    expect(undo).toMatchObject({ status: "proposal_created", proposal: { ops: [{ op: "restore_row" }], preview: { confirmLabel: "Restore line" } } });
    const rev = (await s.view(b.id)).batch.revision;
    expect((await s.view(b.id)).batch.review!.rows.some((r) => r.id === dettol.id)).toBe(false); // still removed until confirmed
    await s.confirmProposal(b.id, (undo as { proposal: { id: string } }).proposal.id);
    const after = (await s.view(b.id)).batch;
    expect(after.revision).toBe(rev + 1);
    expect(after.review!.rows[index]).toEqual(dettol);
    const last = (await s.audit(b.id)).at(-1)!;
    expect(last).toMatchObject({ action: "restore_row", target: { kind: "row", id: dettol.id }, before: null });
    // Undoing the undo removes it again (as a confirmed proposal), never silently.
    const again = await s.interpretCommand(b.id, { text: "undo karo" });
    expect(again).toMatchObject({ status: "proposal_created", proposal: { action: { action: "remove_order_line" } } });
  });

  it("a deleted line whose retailer was removed since is not put back blindly", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const remove = await s.interpretCommand(b.id, { text: "Raju General Store se Dettol remove kar do" });
    await s.confirmProposal(b.id, (remove as { proposal: { id: string } }).proposal.id);
    const deletion = (await s.audit(b.id)).filter((e) => e.action === "delete_row").at(-1)!;
    const v = await s.view(b.id);
    const raju = v.batch.review!.groups.find((g) => g.retailerName.value === "Raju General Store")!;
    const drop = await s.submitEdit(b.id, { op: "delete_group", groupId: raju.id }, v.batch.revision);
    await s.confirmProposal(b.id, (drop as { proposal: { id: string } }).proposal.id);
    await expect(s.proposeRevert(b.id, deletion.id)).rejects.toMatchObject({ code: "REVERT_NOT_POSSIBLE" });
  });
});
