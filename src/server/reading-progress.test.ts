import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markReadingStage, startExtraction } from "@/domain/batch";
import type { ExtractionOutput } from "@/domain/extraction";
import type { Batch } from "@/domain/types";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { ExtractionError, type Extractor, type ExtractorInput } from "./ports";
import { BatchService } from "./service";

/**
 * D-109: the steps of a reading are written by the server as they happen, so the page can follow them. Every write of
 * the batch is recorded here through the store itself, so these tests see exactly what a page polling the server can
 * see, in order: the step is never ahead of the work, and only the atomic save says the lines are saved.
 */

const f = (value: string | null) => ({ status: value === null ? ("missing" as const) : ("present" as const), value, raw: value });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Sharma General Store"), delivery_date_or_instructions: f(null), rows: [{ product_name: f("Maggi 70g"), quantity: f("10"), unit: f("box"), selling_rate: f(null), discount_or_scheme: f(null) }] },
    { retailer_name: f("Gupta Kirana"), delivery_date_or_instructions: f(null), rows: [{ product_name: f("Tata Salt 1kg"), quantity: f("4"), unit: f("packet"), selling_rate: f(null), discount_or_scheme: f(null) }] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);

let dir: string;
let repo: JsonFileRepository;
/** Every batch the store accepted, in order: what a polling page could have seen. */
let saved: Batch[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "reading-progress-"));
  repo = new JsonFileRepository(path.join(dir, "db.json"));
  saved = [];
  const save = repo.saveBatch.bind(repo);
  vi.spyOn(repo, "saveBatch").mockImplementation(async (next, prev, extras) => {
    const ok = await save(next, prev, extras);
    if (ok) saved.push(structuredClone(next));
    return ok;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const service = (extractor: Extractor) => new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor });
const reader = (extract: (input: ExtractorInput) => Promise<ExtractionOutput>, extra: Partial<Extractor> = {}): Extractor => ({ provider: "synthetic", model: null, demo: true, extract, ...extra });
/** What the page could see of one document: its status and, while it is read, the recorded step. */
const seen = (id: string) => saved.filter((b) => b.id === id).map((b) => (b.status === "extracting" ? `extracting:${b.extraction?.progress?.stage ?? "none"}` : b.status));

describe("the server records each step of a reading only once it is true (D-109)", () => {
  it("received at the claim, reading when the request is sent, read when the answer is valid, then the one atomic save", async () => {
    let during: Batch | null = null;
    const core = service(reader(async () => {
      during = (await core.forActor(ANITA).view(id)).batch; // what the page sees while the reader works
      return SLIP;
    }));
    const { id } = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    await core.forActor(ANITA).runExtraction(id);
    expect(seen(id)).toEqual(["uploaded", "extracting:received", "extracting:reading", "extracting:read", "in_review"]);
    expect(during!.extraction?.progress?.stage).toBe("reading");
    const done = (await core.forActor(ANITA).view(id)).batch;
    expect(done.extraction?.progress).toBeUndefined(); // the saved lines, not a step, say it is finished
    expect(done.review?.groups.map((g) => g.retailerName.value)).toEqual(["Sharma General Store", "Gupta Kirana"]);
  });

  it("a step changes neither the revision nor the audit trail; only the save does", async () => {
    const core = service(reader(async () => SLIP));
    const { id } = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    await core.forActor(ANITA).runExtraction(id);
    const reading = saved.filter((b) => b.id === id && b.status === "extracting");
    expect(new Set(reading.map((b) => b.revision))).toEqual(new Set([saved[0].revision]));
    expect(new Set(reading.map((b) => b.edits.length))).toEqual(new Set([saved[0].edits.length]));
    const audit = (await core.forActor(ANITA).audit(id)).map((e) => e.action);
    expect(audit.filter((a) => /stage|reading step/.test(a))).toEqual([]);
  });

  it("a failed reading stops at the step it reached: never read, never saved, and a retry starts again from received", async () => {
    let fail = true;
    const core = service(reader(async () => {
      if (fail) throw new ExtractionError("The document could not be read.");
      return SLIP;
    }));
    const { id } = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    await core.forActor(ANITA).runExtraction(id);
    expect(seen(id)).toEqual(["uploaded", "extracting:received", "extracting:reading", "extraction_failed"]);
    const failed = (await core.forActor(ANITA).view(id)).batch;
    expect(failed.extraction).toMatchObject({ error: "The document could not be read." });
    expect(failed.extraction?.progress?.stage).toBe("reading"); // where it stopped, for the page to show; never "read"
    fail = false;
    saved.length = 0;
    await core.forActor(ANITA).runExtraction(id);
    expect(seen(id)).toEqual(["extracting:received", "extracting:reading", "extracting:read", "in_review"]);
  });

  it("a paid reader: 'reading' only once its request is permitted and about to be sent, not again on its retry", async () => {
    const core = new BatchService({
      storage: new LocalDocumentStorage(path.join(dir, "docs")),
      repo,
      extractor: reader(async (input) => {
        await input.beforeRequest?.(1);
        await input.beforeRequest?.(2); // the adapter's own retry of a failed request
        return SLIP;
      }, { provider: "gemini", model: "gemini-test", demo: false, gatesRequests: true }),
    });
    const { id } = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    await (await core.forActor(ANITA).startReading(id, { allowPaid: true })).finish();
    expect(seen(id)).toEqual(["uploaded", "extracting:received", "extracting:reading", "extracting:read", "in_review"]);
  });

  it("a step that cannot be written does not stop the reading: the save still decides the outcome", async () => {
    const core = service(reader(async () => SLIP));
    const { id } = await core.forActor(ANITA).upload({ bytes: PNG, originalName: "slip.png" });
    const save = repo.saveBatch as unknown as ReturnType<typeof vi.fn>;
    const real = save.getMockImplementation() as (next: Batch, prev: Batch, extras: unknown) => Promise<boolean>;
    save.mockImplementation(async (next: Batch, prev: Batch, extras: unknown) => (next.extraction?.progress?.stage === "reading" ? false : real(next, prev, extras)));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await core.forActor(ANITA).runExtraction(id);
    expect(seen(id)).toEqual(["uploaded", "extracting:received", "extracting:read", "in_review"]);
    expect(error).toHaveBeenCalledWith("reading step not recorded", "reading", expect.any(String));
  });

  it("two documents read at once keep their own steps", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const core = service(reader(async () => {
      await held;
      return SLIP;
    }));
    const a = (await core.forActor(ANITA).upload({ bytes: PNG, originalName: "a.png" })).id;
    const b = (await core.forActor(ANITA).upload({ bytes: new Uint8Array([...PNG, 1]), originalName: "b.png" })).id;
    const first = core.forActor(ANITA).runExtraction(a);
    await vi.waitFor(async () => expect((await core.forActor(ANITA).view(a)).batch.extraction?.progress?.stage).toBe("reading"));
    expect((await core.forActor(ANITA).view(b)).batch.status).toBe("uploaded"); // untouched by the other reading
    const second = core.forActor(ANITA).runExtraction(b);
    await vi.waitFor(async () => expect((await core.forActor(ANITA).view(b)).batch.extraction?.progress?.stage).toBe("reading"));
    release();
    await Promise.all([first, second]);
    expect(seen(a)).toEqual(["uploaded", "extracting:received", "extracting:reading", "extracting:read", "in_review"]);
    expect(seen(b)).toEqual(["uploaded", "extracting:received", "extracting:reading", "extracting:read", "in_review"]);
  });
});

describe("markReadingStage (D-109)", () => {
  const now = new Date("2026-11-12T10:00:00Z");
  const uploaded = { id: "b", status: "uploaded", revision: 0, edits: [], extraction: null, review: null, updatedAt: "2026-11-12T09:00:00Z" } as unknown as Batch;
  const claimed = startExtraction(uploaded, now, { provider: "gemini", model: "m" });

  it("the claim records received, with the reader, and nothing that looks finished", () => {
    expect(claimed.extraction).toEqual({ provider: "gemini", model: "m", demo: false, completedAt: null, error: null, progress: { stage: "received", at: now.toISOString(), since: now.toISOString() } });
  });

  it("moves forward only, keeps the revision and the edits, and refreshes the time a lost reading is judged by", () => {
    const later = new Date(now.getTime() + 5000);
    const reading = markReadingStage(claimed, "reading", later);
    expect(reading.extraction?.progress).toEqual({ stage: "reading", at: later.toISOString(), since: now.toISOString() }); // still measured from the claim
    expect(reading.updatedAt).toBe(later.toISOString());
    expect(reading.revision).toBe(claimed.revision);
    expect(reading.edits).toBe(claimed.edits);
    expect(markReadingStage(reading, "received", later)).toBe(reading);
    expect(markReadingStage(reading, "reading", later)).toBe(reading);
  });

  it("is refused once the document is no longer being read", () => {
    expect(() => markReadingStage(uploaded, "read", now)).toThrow();
  });

  it("without a reader named, a claim clears the earlier result as before", () => {
    expect(startExtraction(uploaded, now).extraction).toBeNull();
  });
});
