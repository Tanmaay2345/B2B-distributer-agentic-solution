import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "../ports";
import { BatchService } from "../service";

/**
 * D-123 (Phase 5 P5.4): on the fallback path, each retailer section is checked by Retailer Identification and Product
 * Recognition, side by side, then consolidated, then saved once. An exact match takes the record's spelling; a
 * look-alike becomes a note; nothing is merged, created, filled in, moved or approved.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string, unit: string | null = "pcs") => ({ product_name: f(product), quantity: f(qty), unit: unit ? f(unit) : none, selling_rate: none, discount_or_scheme: none });
const group = (name: string, rows: ReturnType<typeof row>[]) => ({ retailer_name: f(name), delivery_date_or_instructions: none, rows });
const doc = (groups: ReturnType<typeof group>[], unassigned: ReturnType<typeof row>[] = []): ExtractionOutput => ({ is_sales_document: true, retailer_groups: groups, unassigned_rows: unassigned, document_notes: [] });

/** What Gemini read earlier: the organisation's records. */
const EARLIER = doc([group("Raju General Store", [row("Maggi Masala 70g", "10", "box"), row("Maggi Masala 70g", "6", "box"), row("Tata Salt 1kg", "4")]), group("Patel Kirana Store", [row("Surf Excel 500g", "2")])]);
/** What the fallback (OCR) read later, with its usual misreadings. */
const OCR_READ = doc(
  [group("1) raju general store", [row("maggi masala 70g", "5", null), row("Tata Sallt 1kg", "3")]), group("2) Patel Kirana Stor", [row("Surf Excel 500g", "1")])],
  [row("Lux Soap", "12")],
);

const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };

class FlakyRepository extends JsonFileRepository {
  failListings = 0;
  override async listBatches(orgId: string, options?: { edits?: boolean }) {
    if (this.failListings > 0) {
      this.failListings--;
      throw Object.assign(new Error("connection terminated"), { name: "PostgresError" });
    }
    void options;
    return super.listBatches(orgId);
  }
}

let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "agents-"));
  clock = new Date("2026-11-13T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(ocrAnswer: ExtractionOutput) {
  const repo = new FlakyRepository(path.join(dir, "db.json"));
  let geminiCalls = 0;
  const extractor: Extractor = {
    provider: "test-gemini",
    model: "g-1",
    demo: false,
    extract: async () => {
      if (++geminiCalls === 1) return EARLIER;
      throw new ExtractionError("quota used up", "quota_exhausted");
    },
  };
  const fallback = { ...readerFromExtractor({ provider: "test-ocr", model: "ocr-1", demo: false, extract: async () => ocrAnswer }), kind: "ocr" as const };
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: true, fallbackDocumentReader: fallback });
  return { repo, s: service.forActor(ANITA) };
}
async function read(s: ReturnType<typeof setup>["s"], n: number) {
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await (await s.startReading(b.id, { allowPaid: true })).finish();
  return b.id;
}

describe("section agents on the fallback path (D-123)", () => {
  it("exact names take the record's spelling, look-alikes become notes; sections, lines and quantities never change", async () => {
    const { s } = setup(OCR_READ);
    await read(s, 1); // the earlier document, read by Gemini, still in review: its names are on record
    const id = await read(s, 2);
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    const review = view.batch.review!;
    expect(review.groups.map((g) => [g.retailerName.value, g.retailerName.raw])).toEqual([
      ["Raju General Store", "1) raju general store"],
      ["Patel Kirana Stor", "2) Patel Kirana Stor"], // a look-alike is never renamed
    ]);
    const lines = (gi: number | null) => review.rows.filter((r) => r.groupId === (gi === null ? null : review.groups[gi].id)).map((r) => [r.productName.value, r.productName.raw, r.quantity.value, r.unit.value]);
    expect(lines(0)).toEqual([
      ["Maggi Masala 70g", "maggi masala 70g", 5, null], // the unit is NOT filled in
      ["Tata Sallt 1kg", "Tata Sallt 1kg", 3, "piece"],
    ]);
    expect(lines(1)).toEqual([["Surf Excel 500g", "Surf Excel 500g", 1, "piece"]]);
    expect(lines(null)).toEqual([["Lux Soap", "Lux Soap", 12, "piece"]]);
    expect(review.documentNotes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Retailer "2\) Patel Kirana Stor" looks like "Patel Kirana Store" on record/),
        expect.stringMatching(/"raju general store": "Maggi Masala 70g" has no unit; this retailer has always ordered it in "box"/),
        expect.stringMatching(/product "Tata Sallt 1kg" looks like "Tata Salt 1kg" on record/),
      ]),
    );
    // The look-alike retailer is asked about at placement, exactly as for any reading; nothing was approved.
    expect(view.issues.some((i) => i.code === "RETAILER_NOT_CONFIRMED" && i.groupId === review.groups[1].id)).toBe(true);
    expect(view.orders).toEqual([]);
    const [job] = await s.jobs(id);
    expect(job.path).toBe("fallback");
    expect(job.steps.map((x) => `${x.step}${x.stepKey ? `:${x.stepKey}` : ""}`).sort()).toEqual(
      ["read_document", "fallback_read", "identify_retailer:s0", "recognise_products:s0", "identify_retailer:s1", "recognise_products:s1", "recognise_products:unassigned", "consolidate", "save_reading"].sort(),
    );
    expect(job.steps.every((x) => x.status === "succeeded")).toBe(true);
    const understood = ((await s.audit(id)) as { action: string }[]).filter((e) => e.action === "document_understood");
    expect(understood).toHaveLength(1);
    expect(JSON.stringify(understood[0])).toContain('"consolidation":{"adopted":2,"notes":3,"ignored":0,"agents":5}');
  });

  it("an agent that keeps failing is left out on its last attempt: the reading is still saved, as read", async () => {
    const { s, repo } = setup(doc([group("1) raju general store", [row("maggi masala 70g", "5")])]));
    await read(s, 1);
    repo.failListings = 6; // both agents, all three attempts each
    const id = await read(s, 2);
    for (let i = 0; i < 4 && (await s.view(id)).batch.status === "extracting"; i++) {
      clock = new Date(clock.getTime() + 10 * 60 * 1000);
      await s.recoverJobs(id);
    }
    const view = await s.view(id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups[0].retailerName.value).toBe("raju general store"); // not consolidated (the review still strips the numbering)
    const [job] = await s.jobs(id);
    expect(job.steps.filter((x) => x.step === "identify_retailer" || x.step === "recognise_products").map((x) => [x.attempt, x.status])).toEqual([
      [3, "succeeded"],
      [3, "succeeded"],
    ]);
  });

  it("the Gemini path never runs the agents", async () => {
    const { s } = setup(OCR_READ);
    const id = await read(s, 1);
    expect((await s.jobs(id))[0].steps.map((x) => x.step)).toEqual(["read_document", "save_reading"]);
  });
});
