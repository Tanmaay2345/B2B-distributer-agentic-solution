import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import { unseenEvents, type ProgressEvent } from "@/domain/progress-events";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { ExtractionError, readerFromExtractor, type Extractor } from "../ports";
import { BatchService, FALLBACK_DELAY_MS } from "../service";

/**
 * D-124 (voice agent V1): progress events come only from what is stored — the document and its reading job's steps —
 * in order, each with a stable id that never repeats, and "saved" only once the save is committed. Driven through the
 * real service and the local repository, exactly as the page's status check sees them.
 */
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string) => ({ product_name: f(product), quantity: f(qty), unit: f("pcs"), selling_rate: none, discount_or_scheme: none });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi Masala 70g", "40"), row("Parle-G 100g", "24")] },
    { retailer_name: f("Patel Kirana Store"), delivery_date_or_instructions: none, rows: [row("Tata Salt 1kg", "10")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = (n = 0) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const ANITA = { userId: "anita", orgId: "org-a" };
const fail = (c: ExtractionFailureCategory) => new ExtractionError(`fake ${c}`, c);
type Answer = ExtractionOutput | ExtractionError | (() => Promise<ExtractionOutput>);

class HookedRepository extends JsonFileRepository {
  beforeContext: (() => Promise<void>) | null = null;
  override async listBatches(orgId: string, options?: { edits?: boolean }) {
    await this.beforeContext?.();
    void options;
    return super.listBatches(orgId);
  }
}

let dir: string;
let clock: Date;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "progress-"));
  clock = new Date("2026-11-13T09:00:00.000Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(gemini: Answer[], opts: { fallback?: Answer[]; jobs?: boolean; liveDrafts?: boolean } = {}) {
  const repo = new HookedRepository(path.join(dir, "db.json"));
  const pick = async (list: Answer[], n: number) => {
    const a = list[Math.min(n, list.length) - 1];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a;
  };
  let g = 0;
  let o = 0;
  const extractor: Extractor = { provider: "test-gemini", model: "g-1", demo: false, extract: () => pick(gemini, ++g) };
  const fallbackDocumentReader = opts.fallback ? { ...readerFromExtractor({ provider: "test-ocr", model: "ocr-1", demo: false, extract: () => pick(opts.fallback!, ++o) }), kind: "ocr" as const } : undefined;
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, now: () => clock, sleep: async () => {}, documentJobs: opts.jobs ?? true, fallbackDocumentReader, liveDrafts: opts.liveDrafts });
  return { repo, s: service.forActor(ANITA) };
}
const kinds = (events: ProgressEvent[]) => events.map((e) => e.kind);
const ids = (events: ProgressEvent[]) => events.map((e) => e.id);
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};
/** Every id once, and every earlier list's ids still there, in the same order: what a listener needs to say each once. */
function expectGrowsWithoutRepeats(lists: ProgressEvent[][]) {
  for (const list of lists) expect(new Set(ids(list)).size).toBe(list.length);
  for (let i = 1; i < lists.length; i++) {
    const later = ids(lists[i]);
    const kept = later.filter((x) => ids(lists[i - 1]).includes(x));
    expect(kept).toEqual(ids(lists[i - 1]));
  }
}

describe("Gemini's path (D-124)", () => {
  it("in order, each once, the same ids on every check; checking, placing and saving are ONE combined update", async () => {
    const hold = gate();
    const { s } = setup([async () => (await hold.opened, SLIP)]);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const started = await s.startReading(b.id, { allowPaid: true });
    const done = started.finish();
    await vi.waitFor(async () => expect(kinds((await s.view(b.id)).progress)).toContain("reading_started"));
    const during = (await s.view(b.id)).progress;
    expect(kinds(during)).toEqual(["received", "reading_started"]);
    expect((await s.view(b.id)).progress).toEqual(during); // polling again changes nothing
    hold.open();
    await done;
    const after = (await s.view(b.id)).progress;
    expect(kinds(after)).toEqual(["received", "reading_started", "document_read", "saving", "saved"]);
    expect(after.find((e) => e.kind === "document_read")).toMatchObject({ reader: "primary", sections: 2, lines: 3 });
    expect(after.find((e) => e.kind === "saving")).toMatchObject({ combined: true });
    expect(after.find((e) => e.kind === "saved")).toMatchObject({ retailers: 2, lines: 3, reader: "primary", draftsSaved: null });
    expect(kinds(after)).not.toContain("retailer_checked"); // no invented agent activity on this path
    expectGrowsWithoutRepeats([during, after]);
    expect(unseenEvents(after, new Set(ids(during))).map((e) => e.kind)).toEqual(["document_read", "saving", "saved"]);
  });

  it("'saved' only once the save is committed: while it is still being written, the events stop at saving", async () => {
    const { s, repo } = setup([SLIP]);
    const hold = gate();
    repo.beforeContext = () => hold.opened; // the save step waits before writing anything
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const done = (await s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect(kinds((await s.view(b.id)).progress)).toContain("saving"));
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("extracting");
    expect(kinds(view.progress)).toEqual(["received", "reading_started", "document_read", "saving"]);
    repo.beforeContext = null;
    hold.open();
    await done;
    expect(kinds((await s.view(b.id)).progress).at(-1)).toBe("saved");
  });

  it("with drafts saved at validation (D-120), 'saved' counts the drafts the database holds", async () => {
    const { s } = setup([SLIP], { liveDrafts: true });
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    expect((await s.view(b.id)).progress.at(-1)).toMatchObject({ kind: "saved", draftsSaved: 2 });
  });
});

describe("retries and failures (D-124)", () => {
  it("Gemini busy: a wait with its retry time, then the delayed read, then saved; never a failure in between", async () => {
    const { s } = setup([fail("provider_unavailable"), SLIP], { fallback: [SLIP] }); // the delayed retry exists only with a fallback (D-121)
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const waiting = (await s.view(b.id)).progress;
    expect(kinds(waiting)).toEqual(["received", "reading_started", "reading_waiting"]);
    expect(waiting[2]).toMatchObject({ reason: "busy", retryAt: new Date(clock.getTime() + FALLBACK_DELAY_MS).toISOString() });
    advance(FALLBACK_DELAY_MS);
    await s.recoverJobs(b.id);
    const after = (await s.view(b.id)).progress;
    expect(kinds(after)).toEqual(["received", "reading_started", "reading_waiting", "reading_started", "document_read", "saving", "saved"]);
    expect(after[3]).toMatchObject({ retry: true, reader: "primary" });
    expectGrowsWithoutRepeats([waiting, after]);
  });

  it("a reading that fails: the failure, in plain words, and no saving or saved", async () => {
    const { s } = setup([fail("malformed_output")]);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const events = (await s.view(b.id)).progress;
    expect(kinds(events)).toEqual(["received", "reading_started", "failed"]);
    expect(events[2]).toMatchObject({ reason: "not_readable", canRetry: true });
  });

  it("a save interrupted by the database is tried again: the retry is an event of its own, then saved", async () => {
    const { s, repo } = setup([SLIP]);
    let failNext = true;
    repo.beforeContext = async () => {
      if (failNext) {
        failNext = false;
        throw Object.assign(new Error("connection terminated"), { name: "PostgresError" });
      }
    };
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    advance(10 * 60 * 1000);
    await s.recoverJobs(b.id);
    const events = (await s.view(b.id)).progress;
    expect(kinds(events)).toEqual(["received", "reading_started", "document_read", "saving", "step_retrying", "saved"]);
    expect(events[4]).toMatchObject({ what: "saving", attempt: 2 });
  });

  it("a new reading of the same document (Retry extraction) has new ids: nothing of the first reading is announced again", async () => {
    const { s } = setup([fail("malformed_output"), SLIP]);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const first = (await s.view(b.id)).progress;
    advance(60 * 1000);
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const second = (await s.view(b.id)).progress;
    expect(kinds(second)).toEqual(["received", "reading_started", "document_read", "saving", "saved"]);
    expect(ids(second).some((x) => ids(first).includes(x))).toBe(false);
  });
});

describe("the fallback path (D-124)", () => {
  it("the switch and its reason, the fallback's read, each real section check, consolidation, then the save", async () => {
    const { s } = setup([fail("quota_exhausted")], { fallback: [SLIP] });
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const events = (await s.view(b.id)).progress;
    expect(kinds(events)).toEqual([
      "received",
      "reading_started",
      "fallback_started",
      "reading_started",
      "document_read",
      "checks_started",
      "retailer_checked",
      "products_checked",
      "retailer_checked",
      "products_checked",
      "consolidation_started",
      "consolidated",
      "saving",
      "saved",
    ]);
    expect(events[2]).toMatchObject({ reason: "quota" });
    expect(events[3]).toMatchObject({ reader: "fallback" });
    expect(events[4]).toMatchObject({ reader: "fallback", sections: 2, lines: 3 });
    expect(events[5]).toMatchObject({ sections: 2 });
    expect(events.filter((e) => e.kind === "retailer_checked").map((e) => (e as { name: string }).name)).toEqual(["Raju General Store", "Patel Kirana Store"]);
    expect(events.find((e) => e.kind === "saving")).toMatchObject({ combined: false });
    expect(events.at(-1)).toMatchObject({ kind: "saved", reader: "fallback" });
    expect(new Set(ids(events)).size).toBe(events.length);
  });
});

describe("without document jobs (D-124)", () => {
  it("events from the recorded reading stages alone, ending in saved", async () => {
    const hold = gate();
    const { s } = setup([async () => (await hold.opened, SLIP)], { jobs: false });
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const done = (await s.startReading(b.id, { allowPaid: true })).finish();
    await vi.waitFor(async () => expect(kinds((await s.view(b.id)).progress)).toEqual(["received", "reading_started"]));
    const during = (await s.view(b.id)).progress;
    hold.open();
    await done;
    const events = (await s.view(b.id)).progress;
    // A completed reading no longer keeps its stages (D-109): what is stored now says received, saved.
    expect(kinds(events)).toEqual(["received", "saving", "saved"]);
    expect(events[0].id).toBe(during[0].id); // the same fact keeps its id
    expect(events.find((e) => e.kind === "saving")).toMatchObject({ combined: true });
  });

  it("no approval event exists: an approved document's progress still ends at saved", async () => {
    const { s } = setup([SLIP], { jobs: false });
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const before = (await s.view(b.id)).progress;
    for (const issue of (await s.view(b.id)).issues.filter((i) => i.code === "RETAILER_NOT_CONFIRMED")) await s.answerPlacement(b.id, { target: issue.groupId!, choice: { kind: "new" }, expectedRevision: (await s.view(b.id)).batch.revision });
    await s.confirm(b.id, (await s.view(b.id)).batch.revision);
    const after = (await s.view(b.id)).progress;
    expect((await s.view(b.id)).batch.status).toBe("populated");
    expect(kinds(after)).toEqual(kinds(before));
    expect(JSON.stringify(after)).not.toMatch(/approv/i);
  });

  it("a document never read has no events", async () => {
    const { s } = setup([SLIP]);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    expect((await s.view(b.id)).progress).toEqual([]);
  });
});

