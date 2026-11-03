import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { FixtureExtractor } from "../extractors/fixture";
import { BatchService } from "../service";
import { RuleBasedInterpreter } from "./offline";

/**
 * D-067: conversational read-only questions in English, Hindi, Punjabi and mixed speech become a document summary or
 * a per-retailer quantity table, never "unsupported" and never a change. Change commands keep their own path.
 */
const rules = new RuleBasedInterpreter();
const ask = (text: string) => rules.interpret(text, { retailers: ["Raju General Store", "Annapurna Stores"] } as never);

describe("interpreter: conversational questions", () => {
  it.each([
    "Is document ka saara data table mein dikha do",
    "is document ka sara data dikhao",
    "poora maal table mein dikha do",
    "show me all the data in a table",
    "Show the whole document",
    "summary",
    "what is in this document",
    "सारा डेटा टेबल में दिखा दो",
    "ਸਾਰਾ ਡਾਟਾ ਟੇਬਲ ਵਿੱਚ ਦਿਖਾ ਦਿਓ",
    "saara maal dikha do ji",
  ])("%s → document summary", async (text) => {
    expect(await ask(text)).toEqual({ kind: "query", query: "summary" });
  });

  it.each([
    "Kitna maal kis retailer ne order kiya hai?",
    "kis dukaan ne kitna maal mangaya",
    "How much did each retailer order?",
    "kinna maal kihne order kita",
    "कितना माल किस रिटेलर ने ऑर्डर किया है",
    "ਕਿਸ ਦੁਕਾਨ ਨੇ ਕਿੰਨਾ ਮਾਲ ਮੰਗਾਇਆ",
  ])("%s → quantities by retailer", async (text) => {
    expect(await ask(text)).toEqual({ kind: "query", query: "quantities_by_retailer" });
  });

  it("questions about problems keep their own answers, and change commands are not mistaken for questions", async () => {
    expect(await ask("show all products that need review")).toEqual({ kind: "query", query: "needs_review" });
    expect(await ask("Change Colgate quantity to 30 for Raju General Store")).toMatchObject({ kind: "action", action: { action: "update_order_line" } });
    expect(await ask("Raju General Store ke liye Colgate quantity tees kar do")).toMatchObject({ kind: "action", action: { new_value: "30" } });
  });
});

const f = (status: "present" | "missing" | "unclear", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit: string) => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Raju General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Colgate 100g", "24", "piece"), row("Dettol Soap 75g", "1", "box"), row("Hide & Seek 120g", "3", "box")] },
    { retailer_name: f("present", "Annapurna Stores"), delivery_date_or_instructions: f("missing"), rows: [row("Surf Excel 1kg", "4", "packet"), { ...row("Good Day 100g", "2", "case"), quantity: f("unclear", null) }] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const A = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);
let dir: string;
let core: BatchService;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "conv-queries-"));
  core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: new FixtureExtractor(SLIP), interpreter: new RuleBasedInterpreter() });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("service: answers are read-only tables", () => {
  it("'saara data dikha do' returns every retailer's lines; nothing changes", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const out = await s.interpretCommand(b.id, { text: "Is document ka saara data table mein dikha do" });
    expect(out).toMatchObject({ status: "answer", query: "summary", message: "2 retailers, 5 product lines:" });
    const table = (out as { table: { retailer: string; lines: { product: string; quantity: string; unit: string }[] }[] }).table;
    expect(table.map((t) => t.retailer)).toEqual(["Raju General Store", "Annapurna Stores"]);
    expect(table[0].lines).toEqual([
      { product: "Colgate 100g", quantity: "24", unit: "piece" },
      { product: "Dettol Soap 75g", quantity: "1", unit: "box" },
      { product: "Hide & Seek 120g", quantity: "3", unit: "box" },
    ]);
    expect(table[1].lines[1]).toEqual({ product: "Good Day 100g", quantity: "?", unit: "case" }); // unclear is shown, never filled in
    expect((await s.view(b.id)).batch.revision).toBe(b.revision);
  });

  it("'kitna maal kis retailer ne order kiya' totals per unit, leaving unclear lines out of the totals", async () => {
    const s = core.forActor(A);
    const b = await s.runExtraction((await s.upload({ bytes: PNG, originalName: "slip.png" })).id);
    const out = await s.interpretCommand(b.id, { text: "Kitna maal kis retailer ne order kiya hai?" });
    expect(out).toMatchObject({ status: "answer", query: "quantities_by_retailer" });
    const table = (out as { table: { retailer: string; lines: { product: string; quantity: string; unit: string }[] }[] }).table;
    // Colgate (piece) is one line; Dettol + Hide & Seek (box) are two: each total counts its own lines.
    expect(table[0]).toEqual({ retailer: "Raju General Store", lines: [{ product: "1 line", quantity: "24", unit: "piece" }, { product: "2 lines", quantity: "4", unit: "box" }] });
    expect(table[1].lines).toContainEqual({ product: "1 line with unclear quantity or unit", quantity: "?", unit: "?" });
    expect((await s.view(b.id)).batch.revision).toBe(b.revision);
  });
});
