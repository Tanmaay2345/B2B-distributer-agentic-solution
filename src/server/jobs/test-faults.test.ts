import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { INJECTED_STOP_REASON, readerTestFaults, testFaultFor } from "../extractors/test-faults";
import { CloudVisionOcr } from "../ocr/cloud-vision";
import { ocrDocumentReader } from "../ocr/ocr-reader";
import type { Extractor } from "../ports";
import { BatchService } from "../service";

/**
 * D-138 (M9): the Preview-only switch that makes the PRIMARY reader fail on purpose, so the immediate fallback can be
 * verified against the real Cloud Vision service. Offline here: Gemini is a counting fake (it must never be called for
 * a marked file) and Cloud Vision is the real adapter over a fake fetch. Synthetic names only.
 */
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0, n]);
const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const ANSWER: ExtractionOutput = { is_sales_document: true, retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi"), quantity: f("4"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }], unassigned_rows: [], document_notes: [] };
function visionAnswer(lines: string[]) {
  const words = lines.flatMap((line, i) => {
    let x = 40;
    return line.split(" ").map((text) => {
      const w = 14 * text.length;
      const y = 60 + i * 50;
      const v = [{ x, y }, { x: x + w, y }, { x: x + w, y: y + 28 }, { x, y: y + 28 }];
      x += w + 18;
      return { boundingBox: { vertices: v }, symbols: [...text].map((c) => ({ text: c })), confidence: 0.98 };
    });
  });
  return { responses: [{ fullTextAnnotation: { text: lines.join("\n"), pages: [{ width: 1000, height: 1400, blocks: [{ paragraphs: [{ words }] }] }] } }] };
}

let dir: string;
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "test-faults-"));
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(readerTestFaultsOn: boolean) {
  const gemini = { calls: 0 };
  const extractor: Extractor = { provider: "gemini", model: "gemini-3.6-flash", demo: false, extract: async () => (gemini.calls++, structuredClone(ANSWER)) };
  const visionSent: string[] = [];
  const fetch = (async (url: string | URL | Request) => {
    visionSent.push(String(url));
    return new Response(JSON.stringify(visionAnswer(["1) Raju General Store", "Maggi 4 pcs"])), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const ocr = new CloudVisionOcr({ apiKey: "fake-vision-key-0000", fetch, sleep: async () => {} });
  const clock = new Date("2026-11-14T09:00:00.000Z");
  const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor, fallbackDocumentReader: ocrDocumentReader(ocr), now: () => clock, sleep: async () => {}, documentJobs: true, readerTestFaults: readerTestFaultsOn });
  const s = service.forActor({ userId: "anita", orgId: "org-a" });
  const read = async (name: string, n: number) => {
    const b = await s.upload({ bytes: PNG(n), originalName: name });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    return s.view(b.id);
  };
  return { service, s, read, gemini, visionSent };
}

const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;

describe("the setting (D-138)", () => {
  it("off unless READER_TEST_FAULTS=on; refused in Production with a warning, whatever its value", () => {
    expect(readerTestFaults(env({}))).toBe(false);
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "yes" }))).toBe(false);
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "on" }))).toBe(true); // local development
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "on", VERCEL_ENV: "preview" }))).toBe(true);
    expect(readerTestFaults(env({ READER_TEST_FAULTS: "on", VERCEL_ENV: "production" }))).toBe(false);
    expect(errors.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual(["READER_TEST_FAULTS is ignored in Production without READER_TEST_FAULTS_ORGS; no test faults are injected."]);
  });

  it("markers in the file name, case-insensitive; anything else is no fault", () => {
    expect(testFaultFor("s02__fail_gemini_503__.png")).toBe("provider_unavailable");
    expect(testFaultFor("S05__FAIL_GEMINI_TIMEOUT__.jpg")).toBe("provider_timeout");
    expect(testFaultFor("a__fail_gemini_429__.png")).toBe("rate_limited");
    expect(testFaultFor("a__fail_gemini_quota__.png")).toBe("quota_exhausted");
    expect(testFaultFor("a__fail_gemini_auth__.png")).toBe("credentials");
    expect(testFaultFor("slip.png")).toBeNull();
    expect(testFaultFor("fail_gemini_503.png")).toBeNull();
  });
});

describe("in a document job (D-138)", () => {
  it("a marked file: Gemini is NOT called, Cloud Vision reads at once, and the audit says the failure was injected", async () => {
    const { s, read, gemini, visionSent, service } = setup(true);
    const view = await read("s02__fail_gemini_503__.png", 1);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.extraction).toMatchObject({ provider: "google-cloud-vision", fallbackFrom: { provider: "gemini", category: "provider_unavailable" } });
    expect(gemini.calls).toBe(0);
    expect(visionSent).toHaveLength(1);
    const event = ((await s.audit(view.batch.id)) as { action: string; after?: { reading?: { attempts: { provider: string; stopReason: string | null; errorName: string | null }[] } } }[]).find((e) => e.action === "document_understood")!;
    expect(event.after!.reading!.attempts[0]).toMatchObject({ provider: "gemini", errorName: "InjectedTestFault", stopReason: INJECTED_STOP_REASON });
    // Not counted as a Gemini request or failure: nothing was sent.
    const m = await service.jobMetrics();
    expect(m.providers.gemini).toBeUndefined();
    expect(m.providers["google-cloud-vision"]).toMatchObject({ requests: 1, errors: 0 });
  });

  it("an unmarked file on the same deployment is read by Gemini as usual; Cloud Vision is not called", async () => {
    const { read, gemini, visionSent } = setup(true);
    const view = await read("s02.png", 2);
    expect(view.batch.extraction).toMatchObject({ provider: "gemini" });
    expect(gemini.calls).toBe(1);
    expect(visionSent).toHaveLength(0);
  });

  it("a timeout marker: the fallback reads; an auth marker: a configuration fault — no fallback, the alert line", async () => {
    const { read, gemini, visionSent } = setup(true);
    expect((await read("t__fail_gemini_timeout__.png", 3)).batch.extraction).toMatchObject({ fallbackFrom: { category: "provider_timeout" } });
    const auth = await read("t__fail_gemini_auth__.png", 4);
    expect(auth.batch.status).toBe("extraction_failed");
    expect(auth.batch.extraction!.error).toMatch(/^Injected test failure \(credentials\): gemini was not called/);
    expect(gemini.calls).toBe(0);
    expect(visionSent).toHaveLength(1); // the timeout's only
    expect(errors.mock.calls.map((c: unknown[]) => String(c[0]))).toContain("ALERT document-jobs provider_config gemini credentials");
  });

  it("switched off (as in Production): a marked file is read normally by Gemini", async () => {
    const { read, gemini, visionSent } = setup(false);
    const view = await read("s02__fail_gemini_503__.png", 5);
    expect(view.batch.extraction).toMatchObject({ provider: "gemini" });
    expect(gemini.calls).toBe(1);
    expect(visionSent).toHaveLength(0);
  });
});
