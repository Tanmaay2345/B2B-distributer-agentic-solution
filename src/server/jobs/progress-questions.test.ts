import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import type { Extractor } from "../ports";
import { BatchService } from "../service";

/** D-127: questions during processing through the real service: answers from stored progress, read-only. */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (p: string, q: string) => ({ product_name: f(p), quantity: f(q), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const SLIP: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi 70g", "40")] }, { retailer_name: f("Patel Kirana"), delivery_date_or_instructions: none, rows: [row("Tata Salt 1kg", "10")] }], unassigned_rows: [], document_notes: [] };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "progress-q-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("questions while processing (D-127)", () => {
  it("answered from the stored progress, in the language asked; nothing about the document changes", async () => {
    let open!: () => void;
    const held = new Promise<void>((r) => (open = r));
    const extractor: Extractor = { provider: "test", model: "t", demo: false, extract: async () => (await held, SLIP) };
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor, documentJobs: true, sleep: async () => {} });
    const s = service.forActor({ userId: "anita", orgId: "org-a" });
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    const done = (await s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect((await s.view(b.id)).progress.map((e) => e.kind)).toContain("reading_started"));
    const before = (await s.view(b.id)).batch;
    expect(await s.askProgress(b.id, { text: "How many shops have you identified?" })).toMatchObject({ question: "shops", lang: "en", text: expect.stringMatching(/^I don't know yet/) });
    expect(await s.askProgress(b.id, { text: "kya save ho gaya hai" })).toMatchObject({ question: "saved", lang: "hinglish", text: expect.stringMatching(/^Abhi save nahi hua/) });
    expect(await s.askProgress(b.id, { text: "Raju General Store ki quantity 30 kar do" })).toMatchObject({ question: "change" });
    const after = (await s.view(b.id)).batch;
    expect(after.revision).toBe(before.revision); // a question changes nothing
    expect(after.status).toBe("extracting");
    open();
    await done;
    expect(await s.askProgress(b.id, { text: "कितनी दुकानें मिलीं?" })).toMatchObject({ question: "shops", lang: "hi", text: "2 दुकानों के हिस्से मिले हैं।" });
    expect(await s.askProgress(b.id, { text: "Is everything saved?" })).toMatchObject({ text: "Yes, everything is saved. Approving them is your decision, after you review." });
    expect((await s.view(b.id)).orders).toEqual([]); // nothing approved
  });

  it("only within the caller's own organisation", async () => {
    const extractor: Extractor = { provider: "test", model: "t", demo: false, extract: async () => SLIP };
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor });
    const b = await service.forActor({ userId: "anita", orgId: "org-a" }).upload({ bytes: PNG, originalName: "slip.png" });
    await expect(service.forActor({ userId: "bharat", orgId: "org-b" }).askProgress(b.id, { text: "Is it saved?" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
