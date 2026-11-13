import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { Batch } from "@/domain/types";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { BatchVersion, BatchWriteExtras, Extractor } from "./ports";
import { BatchService, READING_SAVE_ATTEMPTS } from "./service";

/**
 * D-115. P2: a reading that was paid for is not thrown away because its save failed once (the database briefly
 * unavailable, or another write in between); the reading's slot is given back only after its outcome is stored.
 * P3: a reading that is still running after the document was claimed again cannot record anything on the newer claim.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const answer = (retailer: string): ExtractionOutput => ({
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f(retailer), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi Masala 70g"), quantity: f("40"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }],
  unassigned_rows: [],
  document_notes: [],
});
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

/** The local repository, with a hook in front of every save and a log of the order of saves and settlements. */
class FlakyRepository extends JsonFileRepository {
  failSave: (next: Batch) => "throw" | "conflict" | null = () => null;
  log: string[] = [];
  override async saveBatch(batch: Batch, expected: BatchVersion | null, extras?: BatchWriteExtras): Promise<boolean> {
    const failure = this.failSave(batch);
    if (failure === "throw") {
      this.log.push(`save failed (${batch.status})`);
      throw Object.assign(new Error("connection terminated"), { name: "PostgresError" });
    }
    if (failure === "conflict") {
      this.log.push(`save conflict (${batch.status})`);
      return false;
    }
    const ok = await super.saveBatch(batch, expected, extras);
    this.log.push(`saved ${batch.status}`);
    return ok;
  }
  override async settleReading(id: string, outcome: Parameters<JsonFileRepository["settleReading"]>[1]) {
    this.log.push(`settled ${outcome}`);
    return super.settleReading(id, outcome);
  }
}

let dir: string;
let clock: Date;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "reading-claims-"));
  clock = new Date("2026-11-13T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(extractor: Extractor) {
  const repo = new FlakyRepository(path.join(dir, "db.json"));
  const sleep = vi.fn(async (_ms: number) => {});
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep });
  return { repo, sleep, service, s: service.forActor(ANITA) };
}
const reader = (read: () => Promise<ExtractionOutput>): Extractor => ({ provider: "test-reader", model: "t-1", demo: false, extract: read });
const actions = async (s: ReturnType<BatchService["forActor"]>, id: string) => ((await s.audit(id)) as { action: string; after: Record<string, unknown> | null }[]);

describe("a paid reading is not lost when its save fails for a moment (D-115, P2)", () => {
  it("the database fails once on the final save: tried again, saved, and the slot is given back only afterwards", async () => {
    const { repo, sleep, s } = setup(reader(async () => answer("Raju General Store")));
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    let failures = 1;
    repo.failSave = (next) => (next.status === "in_review" && failures-- > 0 ? "throw" : null);
    repo.log = [];
    await s.startReading(b.id, { allowPaid: true }).then((r) => r.finish());
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store"]);
    expect(sleep).toHaveBeenCalledWith(1000);
    // Before D-115 the reservation was settled first and the failed save ended the reading.
    expect(repo.log.filter((l) => /in_review|settled/.test(l))).toEqual(["save failed (in_review)", "saved in_review", "settled succeeded"]);
    expect((await actions(s, b.id)).filter((e) => e.action === "document_understood")).toHaveLength(1); // saved once
  });

  it("another write between loading and saving (a conflict) is tried again with the document reloaded", async () => {
    const { repo, s } = setup(reader(async () => answer("Raju General Store")));
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    let conflicts = 2;
    repo.failSave = (next) => (next.status === "in_review" && conflicts-- > 0 ? "conflict" : null);
    await s.startReading(b.id, { allowPaid: true }).then((r) => r.finish());
    expect((await s.view(b.id)).batch.status).toBe("in_review");
  });

  it("a failure is saved the same way, and an outage longer than the tries is reported, still counted, nothing half-saved", async () => {
    const { repo, sleep, s } = setup(reader(async () => answer("Raju General Store")));
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    repo.failSave = (next) => (next.status === "in_review" ? "throw" : null);
    repo.log = [];
    const started = await s.startReading(b.id, { allowPaid: true });
    await expect(started.finish()).rejects.toThrow("connection terminated");
    expect(repo.log.filter((l) => l.startsWith("save failed"))).toHaveLength(READING_SAVE_ATTEMPTS);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 3000]);
    expect(repo.log.at(-1)).toBe("settled succeeded"); // the paid call happened: it stays counted
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("extracting"); // unchanged: no partial result
    expect(view.batch.review).toBeNull();
    expect(view.orders).toEqual([]);
  });
});

describe("an old reading cannot finish a newer one (D-115, P3)", () => {
  it("a reading still running after the document was claimed again: its steps and its result are refused, the newer result stays", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { s } = setup(
      reader(async () => {
        if (++calls === 1) {
          await held; // the first reading hangs past the stale limit
          return answer("Old Answer Store");
        }
        return answer("New Answer Store");
      }),
    );
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    const first = await s.startReading(b.id, { allowPaid: true });
    const firstDone = first.finish();
    await vi.waitFor(() => expect(calls).toBe(1));
    clock = new Date(clock.getTime() + 6 * 60 * 1000); // past EXTRACTION_STALE_MS: the document counts as stuck
    expect((await s.view(b.id)).canRetryExtraction).toBe(true);
    const second = await s.startReading(b.id, { allowPaid: true });
    expect(second.batch.extraction!.claimId).not.toBe(first.batch.extraction!.claimId);
    await second.finish();
    release();
    await firstDone;
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["New Answer Store"]);
    const events = await actions(s, b.id);
    expect(events.filter((e) => e.action === "document_understood")).toHaveLength(1);
    const discarded = events.filter((e) => e.action === "reading_discarded");
    expect(discarded).toHaveLength(1);
    expect(discarded[0].after).toMatchObject({ outcome: "read", provider: "test-reader" });
    expect(discarded[0].after!.reason).toBe('the document is now "in_review"');
  });

  it("while the newer reading is still running, the old one's progress and result are refused and the document stays with the newer one", async () => {
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldHeld = new Promise<void>((r) => (releaseOld = r));
    const newHeld = new Promise<void>((r) => (releaseNew = r));
    let calls = 0;
    const { s } = setup(
      reader(async () => {
        const mine = ++calls;
        if (mine === 1) {
          await oldHeld;
          return answer("Old Answer Store");
        }
        await newHeld;
        return answer("New Answer Store");
      }),
    );
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    const first = await s.startReading(b.id, { allowPaid: true });
    const firstDone = first.finish();
    await vi.waitFor(() => expect(calls).toBe(1));
    clock = new Date(clock.getTime() + 6 * 60 * 1000);
    const second = await s.startReading(b.id, { allowPaid: true });
    const secondDone = second.finish();
    await vi.waitFor(() => expect(calls).toBe(2));
    releaseOld(); // the old reading answers first, while the newer one holds the document
    await firstDone;
    let view = await s.view(b.id);
    expect(view.batch.status).toBe("extracting");
    expect(view.batch.extraction!.claimId).toBe(second.batch.extraction!.claimId);
    expect(view.batch.review).toBeNull();
    const discarded = (await actions(s, b.id)).find((e) => e.action === "reading_discarded")!;
    expect(discarded.after).toMatchObject({ reason: "a newer reading of the document had started", outcome: "read" });
    releaseNew();
    await secondDone;
    view = await s.view(b.id);
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["New Answer Store"]);
  });

  it("a cancelled document keeps its state; the late result is recorded as not saved", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { s } = setup(reader(async () => (await held, answer("Raju General Store"))));
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    const done = started.finish();
    await s.cancel(b.id);
    release();
    await done;
    expect((await s.view(b.id)).batch.status).toBe("cancelled");
    const discarded = (await actions(s, b.id)).find((e) => e.action === "reading_discarded")!;
    expect(discarded.after).toMatchObject({ reason: "the document was cancelled while it was read" });
  });
});
