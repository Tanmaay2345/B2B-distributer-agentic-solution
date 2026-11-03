import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import type { Extractor } from "./ports";
import { BatchService } from "./service";
import type { SpeechToText } from "./voice/ports";

/**
 * D-064: the public Production demo workspace never starts a paid call. The refusal is on the server, so no
 * client can get round it; a signed-in user of the same deployment is not affected.
 */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const DEMO = { userId: "synthetic-a", orgId: "org-demo", demoWorkspace: true as const };
const REAL = { userId: "anita", orgId: "org-real" };

let dir: string;
let extract: ReturnType<typeof vi.fn>;
let transcribe: ReturnType<typeof vi.fn>;
let core: BatchService;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "demo-workspace-"));
  extract = vi.fn(async () => ({ is_sales_document: true, retailer_groups: [], unassigned_rows: [], document_notes: [] }));
  transcribe = vi.fn(async () => ({ transcript: "show documents", language: "en-IN" }));
  const paidReader = { provider: "gemini", model: "gemini-test", demo: false, extract } as unknown as Extractor;
  const paidSpeech = { provider: "gnani", transcribe } as unknown as SpeechToText;
  core = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor: paidReader, speech: paidSpeech });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);

describe("demo workspace visitors", () => {
  it("can upload and list, but paid reading is refused before Gemini is called", async () => {
    const demo = core.forActor(DEMO);
    const b = await demo.upload({ bytes: PNG, originalName: "demo.png" });
    expect((await demo.list()).map((x) => x.id)).toEqual([b.id]);
    expect(await code(demo.startReading(b.id, { allowPaid: true }))).toBe("FEATURE_DISABLED");
    expect(await code(demo.runExtraction(b.id))).toBe("FEATURE_DISABLED");
    expect(extract).not.toHaveBeenCalled();
    expect((await demo.view(b.id)).batch.status).toBe("uploaded"); // nothing claimed or changed
  });

  it("paid voice is refused before Gnani is called, and voice is reported as off", async () => {
    const demo = core.forActor(DEMO);
    expect(await code(demo.transcribe({ audio: new Uint8Array([1, 2, 3]) }))).toBe("FEATURE_DISABLED");
    expect(transcribe).not.toHaveBeenCalled();
    expect(await demo.voiceInfo()).toMatchObject({ enabled: false });
  });

  it("a signed-in user of the same deployment keeps paid reading (with confirmation)", async () => {
    const real = core.forActor(REAL);
    const b = await real.upload({ bytes: PNG, originalName: "real.png" });
    expect(await code(real.startReading(b.id))).toBe("PAID_CONFIRMATION_REQUIRED");
    const started = await real.startReading(b.id, { allowPaid: true });
    await started.finish();
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await real.voiceInfo()).toMatchObject({ provider: "gnani", enabled: true });
  });

  it("the demo workspace cannot see a real organisation's documents", async () => {
    await core.forActor(REAL).upload({ bytes: PNG, originalName: "real.png" });
    expect(await core.forActor(DEMO).list()).toEqual([]);
  });
});

describe("demo workspace: manual entry instead of paid reading", () => {
  it("an uploaded document can be entered by hand without any reading, and opens for review", async () => {
    const demo = core.forActor(DEMO);
    const b = await demo.upload({ bytes: PNG, originalName: "manual.png" });
    const started = await demo.startManualEntry(b.id);
    expect(started.status).toBe("in_review");
    expect(extract).not.toHaveBeenCalled();
    expect((await demo.view(b.id)).batch.status).toBe("in_review");
  });
});
