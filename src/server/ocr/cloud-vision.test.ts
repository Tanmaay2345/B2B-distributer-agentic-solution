import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkExtractionResult } from "@/domain/extraction-result";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import { fallbackDocumentReaderConfig } from "../container";
import { ExtractionError, ProviderCallRefused, type Extractor, type ProviderAttemptRecord } from "../ports";
import { BatchService } from "../service";
import { boxOf, CloudVisionOcr, parseAnswer } from "./cloud-vision";
import { ocrDocumentReader } from "./ocr-reader";

/**
 * D-122 (Phase 5 P5.3): the Cloud Vision adapter, offline. Answers are SYNTHETIC, built in the shape Google documents for
 * `images:annotate` / `files:annotate` (fullTextAnnotation → pages → blocks → paragraphs → words → symbols); no request
 * leaves the machine and the key below is not a credential. Real recorded answers come with the P5.6 benchmark.
 */
const KEY = "fake-vision-key-0000";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 7]);

/** A Vision page from lines of text: pixel vertices on a 1000×1400 image; `~` after a word marks low confidence. */
function visionPage(lines: string[], opts: { normalised?: boolean; noConfidence?: boolean } = {}) {
  const W = 1000;
  const H = 1400;
  const words = lines.flatMap((line, i) => {
    let x = 40;
    return line.split(" ").map((token) => {
      const low = token.endsWith("~");
      const text = low ? token.slice(0, -1) : token;
      const w = 14 * text.length;
      const y = 60 + i * 50;
      const v = [
        { x, y },
        { x: x + w, y },
        { x: x + w, y: y + 28 },
        { x, y: y + 28 },
      ];
      x += w + 18;
      return {
        boundingBox: opts.normalised ? { normalizedVertices: v.map((p) => ({ x: p.x / W, y: p.y / H })) } : { vertices: v },
        symbols: [...text].map((c) => ({ text: c })),
        ...(opts.noConfidence ? {} : { confidence: low ? 0.41 : 0.98 }),
      };
    });
  });
  return { width: opts.normalised ? 0 : W, height: opts.normalised ? 0 : H, blocks: [{ paragraphs: [{ words }] }] };
}
const imageAnswer = (lines: string[], opts = {}) => ({ responses: [{ fullTextAnnotation: { text: lines.join("\n"), pages: [visionPage(lines, opts)] } }] });
const SLIP = ["1) Raju General Store", "Maggi Masala 70g - 40 pcs", "Parle-G 100g x 24", "2) Patel Kirana", "Tata Salt 10 pcs"];
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const googleError = (code: number, status: string, message = "x") => ({ error: { code, status, message } });

function client(responses: (Response | Error | "hang")[], opts: { timeoutMs?: number } = {}) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init! });
    const next = responses[Math.min(sent.length, responses.length) - 1];
    if (next === "hang") return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof globalThis.fetch;
  const sleeps: number[] = [];
  const ocr = new CloudVisionOcr({ apiKey: KEY, fetch, sleep: async (ms) => void sleeps.push(ms), timeoutMs: opts.timeoutMs });
  return { ocr, sent, sleeps };
}
async function readWith(ocr: CloudVisionOcr, bytes = PNG, mimeType: "image/png" | "application/pdf" = "image/png") {
  const permits: number[] = [];
  let attempts: ProviderAttemptRecord[] = [];
  const run = ocr.read({ bytes, mimeType, beforeRequest: async (n) => void permits.push(n), onAttempts: (a) => (attempts = a) });
  return { run, permits, attempts: () => attempts };
}

/** A real PDF with `pages` blank pages (the page count is what the adapter checks). */
async function pdfOf(pages: number): Promise<Uint8Array<ArrayBuffer>> {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return new Uint8Array(await doc.save());
}

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("the request (D-122)", () => {
  it("a photo: images:annotate, DOCUMENT_TEXT_DETECTION, the file inline, the key only in its header", async () => {
    const { ocr, sent } = client([json(imageAnswer(SLIP))]);
    const { run, permits } = await readWith(ocr);
    const pages = await run;
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://vision.googleapis.com/v1/images:annotate");
    const headers = sent[0].init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(KEY);
    expect(sent[0].url).not.toContain(KEY);
    const body = JSON.parse(String(sent[0].init.body));
    expect(body.requests[0]).toEqual({ image: { content: Buffer.from(PNG).toString("base64") }, features: [{ type: "DOCUMENT_TEXT_DETECTION" }], imageContext: { languageHints: ["en", "hi"] } });
    expect(String(sent[0].init.body)).not.toContain(KEY);
    expect(permits).toEqual([1]);
    expect(pages[0].words.slice(0, 3).map((w) => w.text)).toEqual(["1)", "Raju", "General"]);
    expect(pages[0].words[1].box).toEqual([86 / 1000, 60 / 1400, (86 + 56) / 1000, 88 / 1400]);
  });

  it("a PDF: files:annotate for exactly its pages; each page's words keep its page number; billed per page (D-137)", async () => {
    const answer = { responses: [{ totalPages: 2, responses: [{ fullTextAnnotation: { pages: [visionPage(SLIP.slice(0, 3), { normalised: true })] }, context: { pageNumber: 1 } }, { fullTextAnnotation: { pages: [visionPage(SLIP.slice(3), { normalised: true })] }, context: { pageNumber: 2 } }] }] };
    const { ocr, sent } = client([json(answer)]);
    const r = await readWith(ocr, await pdfOf(2), "application/pdf");
    const pages = await r.run;
    expect(sent[0].url).toBe("https://vision.googleapis.com/v1/files:annotate");
    expect(JSON.parse(String(sent[0].init.body)).requests[0]).toMatchObject({ inputConfig: { mimeType: "application/pdf" }, pages: [1, 2] });
    expect(pages.map((p) => p.page)).toEqual([1, 2]);
    expect(pages[1].words.map((w) => w.text).join(" ")).toBe("2) Patel Kirana Tata Salt 10 pcs");
    expect(r.attempts().at(-1)).toMatchObject({ outcome: "answered", units: 2 });
  });

  it("D-137: a PDF over 5 pages is refused whole before anything is sent — never read in part", async () => {
    const { ocr, sent } = client([]);
    const error = await (await readWith(ocr, await pdfOf(6), "application/pdf")).run.catch((e) => e);
    expect(error).toMatchObject({ category: "document_too_large" });
    expect(error.message).toMatch(/6 pages; the backup reader \(Cloud Vision\) reads at most 5, so it was not read rather than read in part/);
    expect(sent).toHaveLength(0);
    // 5 pages is within the limit.
    const ok = client([json({ responses: [{ responses: Array.from({ length: 5 }, (_, i) => ({ fullTextAnnotation: { pages: [visionPage(SLIP, { normalised: true })] }, context: { pageNumber: i + 1 } })) }] })]);
    expect((await (await readWith(ok.ocr, await pdfOf(5), "application/pdf")).run).map((p) => p.page)).toEqual([1, 2, 3, 4, 5]);
  });

  it("D-137: an answer that covers fewer pages than the PDF has is refused (incomplete), never saved as the whole order", async () => {
    const oneOfThree = { responses: [{ responses: [{ fullTextAnnotation: { pages: [visionPage(SLIP, { normalised: true })] }, context: { pageNumber: 1 } }] }] };
    const { ocr } = client([json(oneOfThree)]);
    const error = await (await readWith(ocr, await pdfOf(3), "application/pdf")).run.catch((e) => e);
    expect(error).toMatchObject({ category: "incomplete_output" });
    expect(error.message).toMatch(/returned 1 of this PDF's 3 pages, so nothing was saved/);
  });

  it("D-137: a file that only claims to be a PDF is refused before sending", async () => {
    const { ocr, sent } = client([]);
    expect(await (await readWith(ocr, PDF, "application/pdf")).run.catch((e) => e)).toMatchObject({ category: "invalid_request" });
    expect(sent).toHaveLength(0);
  });
});

describe("failures and retries (D-122)", () => {
  it("a 503 then an answer: one retry after a short wait, each request asked for first, both attempts recorded", async () => {
    const { ocr, sent, sleeps } = client([json(googleError(503, "UNAVAILABLE"), 503), json(imageAnswer(SLIP))]);
    const r = await readWith(ocr);
    await r.run;
    expect(sent).toHaveLength(2);
    expect(r.permits).toEqual([1, 2]);
    expect(sleeps).toEqual([2000]);
    expect(r.attempts().map((a) => [a.n, a.outcome, a.category, a.provider])).toEqual([
      [1, "error", "provider_unavailable", "google-cloud-vision"],
      [2, "answered", null, "google-cloud-vision"],
    ]);
  });

  it("503 twice: stops at 2 requests, provider_unavailable (a temporary failure)", async () => {
    const { ocr, sent } = client([json(googleError(503, "UNAVAILABLE"), 503)]);
    await expect((await readWith(ocr)).run).rejects.toMatchObject({ category: "provider_unavailable" });
    expect(sent).toHaveLength(2);
  });

  it.each([
    [401, "UNAUTHENTICATED", {}, "credentials"],
    [403, "PERMISSION_DENIED", {}, "credentials"],
    [400, "INVALID_ARGUMENT", {}, "invalid_request"],
    [429, "RESOURCE_EXHAUSTED", { "retry-after": "72000" }, "quota_exhausted"],
  ] as const)("%i: no retry, %s", async (status, name, headers, category) => {
    const { ocr, sent } = client([json(googleError(status, name), status, headers)]);
    await expect((await readWith(ocr)).run).rejects.toMatchObject({ category });
    expect(sent).toHaveLength(1);
  });

  it("a 403 names Google's reason (ErrorInfo) in the message and the log, never the key (Production E2E 2026-11-15)", async () => {
    const body = { error: { code: 403, status: "PERMISSION_DENIED", message: "Cloud Vision API has not been used in project 123 before or it is disabled.", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED", domain: "googleapis.com", metadata: { consumer: "projects/123", service: "vision.googleapis.com" } }] } };
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    const { ocr, sent } = client([json(body, 403)]);
    await expect((await readWith(ocr)).run).rejects.toMatchObject({ category: "credentials", message: expect.stringContaining("(Google: SERVICE_DISABLED)") });
    expect(sent).toHaveLength(1);
    expect(logged.join("\n")).toContain('"reasons":["SERVICE_DISABLED"]');
    expect(logged.join("\n")).not.toContain("fake");
    spy.mockRestore();
  });

  it("no answer in time: the request is cancelled, retried once, then provider_timeout", async () => {
    const { ocr, sent } = client(["hang"], { timeoutMs: 20 });
    const r = await readWith(ocr);
    await expect(r.run).rejects.toMatchObject({ category: "provider_timeout" });
    expect(sent).toHaveLength(2);
    expect(r.attempts().map((a) => a.outcome)).toEqual(["timed_out", "timed_out"]);
  });

  it("a lost connection: network, with its cause code and never its message", async () => {
    const lost = Object.assign(new TypeError("fetch failed https://secret.example"), { cause: { code: "ECONNRESET" } });
    const { ocr } = client([lost]);
    const r = await readWith(ocr);
    await expect(r.run).rejects.toMatchObject({ category: "network" });
    expect(r.attempts()[0]).toMatchObject({ causeCodes: ["ECONNRESET"], errorName: "TypeError" });
    expect(JSON.stringify(r.attempts())).not.toContain("secret.example");
  });

  it("a request the limits refuse is never sent", async () => {
    const { ocr, sent } = client([json(imageAnswer(SLIP))]);
    const run = ocr.read({ bytes: PNG, mimeType: "image/png", beforeRequest: async () => { throw new ProviderCallRefused("daily limit reached"); } });
    await expect(run).rejects.toBeInstanceOf(ProviderCallRefused);
    expect(sent).toHaveLength(0);
  });

  it("the key never appears in a message, even when Google repeats it", async () => {
    const { ocr } = client([json(googleError(400, "INVALID_ARGUMENT", `bad key ${KEY} given`), 400)]);
    const error = (await (await readWith(ocr)).run.catch((e: unknown) => e)) as ExtractionError;
    expect(error.message).toContain("[REDACTED]");
    expect(error.message).not.toContain(KEY);
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain(KEY);
  });

  it("an answer that is not Google's shape, or an error for the image itself, is a failure with its own category", () => {
    expect(parseAnswer("<html>", false)).toMatchObject({ category: "malformed_output" });
    expect(parseAnswer(JSON.stringify({ responses: [] }), false)).toMatchObject({ category: "malformed_output" });
    expect(parseAnswer(JSON.stringify({ responses: [{ error: { code: 3, message: "Bad image data." } }] }), false)).toMatchObject({ category: "invalid_request" });
    expect(parseAnswer(JSON.stringify({ responses: [{ error: { code: 13, message: "internal" } }] }), false)).toMatchObject({ category: "provider_error" });
    expect(parseAnswer(JSON.stringify({ responses: [{}] }), false)).toEqual([{ page: 1, words: [] }]); // no text found: an answer
  });

  it("boxes: pixels or normalised, clamped to the page; a word without a confidence counts as unsure", () => {
    expect(boxOf({ vertices: [{ x: 100, y: 0 }, { x: 300 }, { x: 300, y: 50 }, { y: 50 }] }, 1000, 100)).toEqual([0, 0, 0.3, 0.5]);
    expect(boxOf({ normalizedVertices: [{ x: 0.1, y: 0.2 }, { x: 1.2, y: 0.3 }] }, 0, 0)).toEqual([0.1, 0.2, 1, 0.3]);
    expect(boxOf({ vertices: [{ x: 5, y: 5 }] }, 10, 10)).toBeNull();
    const pages = parseAnswer(JSON.stringify(imageAnswer(["Maggi 40 pcs"], { noConfidence: true })), false);
    expect((pages as { words: { confidence: number }[] }[])[0].words.every((w) => w.confidence === 0)).toBe(true);
  });
});

describe("the fallback reader: OCR + rules (D-122)", () => {
  it("returns a checked result of kind ocr with evidence for its values; low confidence becomes unclear", async () => {
    const { ocr } = client([json(imageAnswer(["Raju General Store", "Maggi Masala 40~ pcs"]))]);
    const result = await ocrDocumentReader(ocr).read({ bytes: PNG, mimeType: "image/png" });
    expect(checkExtractionResult(result).ok).toBe(true);
    expect(result.source).toEqual({ kind: "ocr", provider: "google-cloud-vision", model: "document_text_detection", servedModel: null });
    expect(result.output.retailer_groups[0].rows[0].quantity).toEqual({ status: "unclear", value: null, raw: "40" });
    expect(result.evidence!.fields.length).toBeGreaterThan(0);
    expect(result.attempts).toHaveLength(1);
  });

  it("text without any order line is a failure (incomplete_output), not an empty order", async () => {
    const { ocr } = client([json(imageAnswer(["Happy Diwali"]))]);
    await expect(ocrDocumentReader(ocr).read({ bytes: PNG, mimeType: "image/png" })).rejects.toMatchObject({ category: "incomplete_output" });
  });
});

describe("configuration (D-122)", () => {
  const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;
  it("off unless FALLBACK_READER=cloud-vision with a key; a bad setting means no fallback, never a half-configured one", () => {
    expect(fallbackDocumentReaderConfig(env({}))).toEqual({});
    expect(fallbackDocumentReaderConfig(env({ FALLBACK_READER: "off" }))).toEqual({});
    expect(fallbackDocumentReaderConfig(env({ FALLBACK_READER: "cloud-vision" }))).toEqual({});
    expect(fallbackDocumentReaderConfig(env({ FALLBACK_READER: "tesseract", GOOGLE_CLOUD_VISION_API_KEY: KEY }))).toEqual({});
    expect(fallbackDocumentReaderConfig(env({ FALLBACK_READER: "cloud-vision", GOOGLE_CLOUD_VISION_API_KEY: KEY, OCR_MIN_CONFIDENCE: "2" }))).toEqual({});
    const on = fallbackDocumentReaderConfig(env({ FALLBACK_READER: "cloud-vision", GOOGLE_CLOUD_VISION_API_KEY: KEY }));
    expect(on.fallbackDocumentReader).toMatchObject({ kind: "ocr", provider: "google-cloud-vision" });
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain(KEY);
  });

  it("CLOUD_VISION_MAX_ATTEMPTS=1: a 503 is not retried — exactly one request per reading (cost-controlled test)", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (calls++, json(googleError(503, "UNAVAILABLE"), 503))));
    try {
      const base = { FALLBACK_READER: "cloud-vision", GOOGLE_CLOUD_VISION_API_KEY: KEY };
      for (const bad of ["0", "4", "1.5", "one"]) expect(fallbackDocumentReaderConfig(env({ ...base, CLOUD_VISION_MAX_ATTEMPTS: bad }))).toEqual({});
      const one = fallbackDocumentReaderConfig(env({ ...base, CLOUD_VISION_MAX_ATTEMPTS: "1" })).fallbackDocumentReader!;
      await expect(one.read({ bytes: PNG, mimeType: "image/png", beforeRequest: async () => {} })).rejects.toMatchObject({ category: "provider_unavailable" });
      expect(calls).toBe(1);
      calls = 0;
      const dflt = fallbackDocumentReaderConfig(env(base)).fallbackDocumentReader!;
      await expect(dflt.read({ bytes: PNG, mimeType: "image/png", beforeRequest: async () => {} })).rejects.toMatchObject({ category: "provider_unavailable" });
      expect(calls).toBe(2); // unset: the default one retry
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20_000);
});

describe("end to end in a document job (D-121 + D-122)", () => {
  let dir: string;
  beforeEach(async () => (dir = await mkdtemp(path.join(tmpdir(), "vision-job-"))));
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  it("Gemini's quota is used up → Cloud Vision reads → the review has OCR's sections, marked as the fallback's, nothing approved", async () => {
    const clock = new Date("2026-11-13T09:00:00.000Z");
    const extractor: Extractor = { provider: "test-gemini", model: "g-1", demo: false, extract: async () => { throw new ExtractionError("quota", "quota_exhausted"); } };
    const { ocr, sent } = client([json(imageAnswer(SLIP))]);
    const service = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor, now: () => clock, sleep: async () => {}, documentJobs: true, fallbackDocumentReader: ocrDocumentReader(ocr) });
    const s = service.forActor({ userId: "anita", orgId: "org-a" });
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    await (await s.startReading(b.id, { allowPaid: true })).finish();
    const view = await s.view(b.id);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.extraction).toMatchObject({ provider: "google-cloud-vision", fallbackFrom: { provider: "test-gemini", category: "quota_exhausted" } });
    expect(view.batch.review!.groups.map((g) => g.retailerName.value)).toEqual(["Raju General Store", "Patel Kirana"]);
    expect(view.batch.review!.rows.map((r) => [r.productName.value, r.quantity.value])).toEqual([
      ["Maggi Masala 70g", 40],
      ["Parle-G 100g", 24],
      ["Tata Salt", 10],
    ]);
    expect(view.orders).toEqual([]);
    expect(sent).toHaveLength(1);
    expect((await s.jobs(b.id))[0].path).toBe("fallback");
  });
});
