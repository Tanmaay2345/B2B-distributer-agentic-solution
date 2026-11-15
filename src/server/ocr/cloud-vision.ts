import type { ExtractionFailureCategory } from "@/domain/extraction-failure";
import type { Box, OcrPage, OcrWord } from "@/domain/ocr-structure";
import { causeCodes, isHardQuota, providerErrorFromBody, type ProviderErrorDetails } from "../extractors/gemini-errors";
import { pdfPageCount } from "../document-limits";
import { ExtractionError, type ExtractorInput, type ProviderAttemptRecord } from "../ports";

/**
 * Google Cloud Vision OCR for the fallback path (D-122, Phase 5 P5.3). Off unless configured (FALLBACK_READER=cloud-vision
 * with GOOGLE_CLOUD_VISION_API_KEY); used only by a document job after Gemini failed in a way that allows a fallback.
 *
 * REST, `DOCUMENT_TEXT_DETECTION` (dense text, handwriting): `images:annotate` for a photo, `files:annotate` for a PDF
 * (Google reads at most 5 pages of it). The document goes inline as base64 (Vision's request limit is 10 MB; uploads are
 * at most 4 MB, D-057). The key goes in the `x-goog-api-key` header, never in the URL, and is never logged or stored.
 *
 * Requests: at most 2 (one more after a 5xx, a short rate limit, a time-out or a lost connection), each asking for
 * permission first (`beforeRequest`, D-085), 30 s each. Only words, their boxes and confidences come back; nothing
 * from Google's answer is kept except what the structuring rules turn into fields and evidence.
 */

export const CLOUD_VISION_PROVIDER = "google-cloud-vision";
export const CLOUD_VISION_FEATURE = "DOCUMENT_TEXT_DETECTION";
export const CLOUD_VISION_MAX_ATTEMPTS = 2;
export const CLOUD_VISION_TIMEOUT_MS = 30_000;
const ENDPOINT = "https://vision.googleapis.com/v1";
const RETRY_WAIT_MS = 2_000;
const MAX_PROVIDER_WAIT_S = 10;
/** D-137: Vision's synchronous PDF reading takes at most 5 pages. A longer PDF is refused whole, never read in part. */
export const CLOUD_VISION_MAX_PDF_PAGES = 5;

/** An OCR provider: words and positions per page, nothing structured. */
export interface OcrReader {
  readonly provider: string;
  readonly model: string | null;
  /** True: the adapter awaits `beforeRequest` itself before every request. */
  readonly gatesRequests: true;
  read(input: ExtractorInput): Promise<OcrPage[]>;
}

export interface CloudVisionOptions {
  apiKey: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Languages to expect; Vision detects others too. */
  languageHints?: string[];
}

interface Attempt {
  n: number;
  startedSeconds: number;
  seconds: number;
  outcome: ProviderAttemptRecord["outcome"];
  error: ProviderErrorDetails | null;
  category: ExtractionFailureCategory | null;
  waitSeconds: number | null;
  stopReason: string | null;
  /** Billed units on the answered request: 1 for an image, the page count for a PDF (D-137). */
  units?: number | null;
}

export class CloudVisionOcr implements OcrReader {
  readonly provider = CLOUD_VISION_PROVIDER;
  readonly model = CLOUD_VISION_FEATURE.toLowerCase();
  readonly gatesRequests = true as const;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly languageHints: string[];

  constructor(options: CloudVisionOptions) {
    const key = options.apiKey?.trim();
    if (!key) throw new Error("GOOGLE_CLOUD_VISION_API_KEY is not set.");
    this.apiKey = key;
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? CLOUD_VISION_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? CLOUD_VISION_MAX_ATTEMPTS, 3));
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? Date.now;
    this.languageHints = options.languageHints ?? ["en", "hi"];
  }

  async read(input: ExtractorInput): Promise<OcrPage[]> {
    const pdf = input.mimeType === "application/pdf";
    // D-137: a PDF is read whole or not at all. Counted before anything is sent (no request, nothing billed).
    const pageCount = pdf ? await pdfPageCount(input.bytes) : 1;
    if (pageCount === null) throw new ExtractionError("The backup reader (Cloud Vision) could not open this PDF, so it was not read. Retry later, or enter the order manually.", "invalid_request");
    if (pageCount > CLOUD_VISION_MAX_PDF_PAGES) {
      throw new ExtractionError(`This PDF has ${pageCount} pages; the backup reader (Cloud Vision) reads at most ${CLOUD_VISION_MAX_PDF_PAGES}, so it was not read rather than read in part. Retry later, when the main reader may be back, or upload at most ${CLOUD_VISION_MAX_PDF_PAGES} pages at a time.`, "document_too_large");
    }
    const PDF_PAGES = Array.from({ length: pageCount }, (_, i) => i + 1);
    const content = Buffer.from(input.bytes).toString("base64");
    const features = [{ type: CLOUD_VISION_FEATURE }];
    const imageContext = { languageHints: this.languageHints };
    const url = `${ENDPOINT}/${pdf ? "files:annotate" : "images:annotate"}`;
    const body = JSON.stringify(
      pdf
        ? { requests: [{ inputConfig: { content, mimeType: "application/pdf" }, features, imageContext, pages: PDF_PAGES }] }
        : { requests: [{ image: { content }, features, imageContext }] },
    );
    const t0 = this.now();
    const attempts: Attempt[] = [];
    const report = () => input.onAttempts?.(attempts.map(record));
    try {
      for (let n = 1; ; n++) {
        try {
          await input.beforeRequest?.(n);
        } catch (e) {
          attempts.push({ n, startedSeconds: (this.now() - t0) / 1000, seconds: 0, outcome: "refused", error: null, category: e instanceof ExtractionError ? e.category : "limit_refused", waitSeconds: null, stopReason: "request not permitted" });
          throw e;
        }
        const started = this.now();
        const attempt: Attempt = { n, startedSeconds: (started - t0) / 1000, seconds: 0, outcome: "answered", error: null, category: null, waitSeconds: null, stopReason: null };
        attempts.push(attempt);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        let failure: ProviderErrorDetails;
        try {
          const res = await this.fetchFn(url, { method: "POST", headers: { "content-type": "application/json; charset=utf-8", "x-goog-api-key": this.apiKey }, body, signal: controller.signal });
          const text = await res.text();
          attempt.seconds = (this.now() - started) / 1000;
          if (res.ok) {
            const pages = parseAnswer(text, pdf);
            if (pages instanceof ExtractionError) {
              attempt.outcome = "error";
              attempt.category = pages.category;
              attempt.stopReason = "the answer could not be used";
              throw pages;
            }
            attempt.units = pageCount; // billed as answered, whatever its content
            // D-137: an answer for fewer pages than the PDF has would be an order read in part: refused, never saved.
            if (pdf && pages.length < pageCount) {
              attempt.outcome = "error";
              attempt.category = "incomplete_output";
              attempt.stopReason = `answer covered ${pages.length} of ${pageCount} pages`;
              throw new ExtractionError(`The backup reader (Cloud Vision) returned ${pages.length} of this PDF's ${pageCount} pages, so nothing was saved. Retry later, or enter the order manually.`, "incomplete_output");
            }
            return pages;
          }
          failure = providerErrorFromBody(text, res.status, res.headers, (s) => this.redact(s));
        } catch (e) {
          if (e instanceof ExtractionError) throw e;
          attempt.seconds = (this.now() - started) / 1000;
          const aborted = controller.signal.aborted;
          failure = { kind: aborted ? "aborted" : "network", httpStatus: null, status: null, message: null, quota: [], retryAfterSeconds: null, retryDelaySeconds: null, errorName: e instanceof Error ? e.name : "Error", causeCodes: causeCodes(e), bodyKind: null };
        } finally {
          clearTimeout(timer);
        }
        attempt.outcome = failure.kind === "aborted" ? "timed_out" : "error";
        attempt.error = failure;
        attempt.category = categoryOf(failure);
        const plan = this.retryPlan(failure, n);
        if (typeof plan === "string") {
          attempt.stopReason = plan;
          throw this.toError(failure, attempt.category);
        }
        attempt.waitSeconds = plan / 1000;
        await this.sleep(plan);
      }
    } finally {
      report();
    }
  }

  private retryPlan(d: ProviderErrorDetails, n: number): number | string {
    const s = d.httpStatus;
    const transient = d.kind !== "http" || s === 429 || s === 500 || s === 502 || s === 503 || s === 504;
    if (!transient) return "not a transient error";
    if (isHardQuota(d)) return "daily or zero quota: retrying cannot succeed";
    if (n >= this.maxAttempts) return `attempt limit reached (${this.maxAttempts})`;
    const asked = d.retryAfterSeconds ?? d.retryDelaySeconds;
    if (asked !== null && asked > MAX_PROVIDER_WAIT_S) return `Google asked to wait ${Math.round(asked)} s, longer than allowed`;
    return asked !== null ? asked * 1000 : RETRY_WAIT_MS;
  }

  /** What the person sees. Never the key; Google's own text only for a 400 (it names what was wrong). */
  private toError(d: ProviderErrorDetails, category: ExtractionFailureCategory): ExtractionError {
    console.error("cloud vision error:", JSON.stringify({ httpStatus: d.httpStatus, status: d.status, reasons: d.reasons ?? [], bodyKind: d.bodyKind, errorName: d.errorName, causeCodes: d.causeCodes, retryAfterSeconds: d.retryAfterSeconds }));
    const s = d.httpStatus;
    if (s === 401 || s === 403) return new ExtractionError(`The fallback reader (Cloud Vision) rejected the server's credentials${d.reasons?.length ? ` (Google: ${d.reasons.join(", ")})` : ""}. Check GOOGLE_CLOUD_VISION_API_KEY and that the Vision API is enabled. Enter the order manually meanwhile.`, category);
    if (s === 429) return new ExtractionError(category === "quota_exhausted" ? "The fallback reader's (Cloud Vision) quota is used up. Enter the order manually." : "The fallback reader (Cloud Vision) is rate-limited. Retry in a few minutes, or enter the order manually.", category);
    if (s === 400) return new ExtractionError(`The fallback reader (Cloud Vision) could not process this file: ${(d.message ?? "invalid request").slice(0, 200)}`, category);
    if (s !== null && s >= 500) return new ExtractionError(`The fallback reader (Cloud Vision) is temporarily unavailable (${s}). Retry later, or enter the order manually.`, category);
    if (s !== null) return new ExtractionError(`The fallback reader (Cloud Vision) request failed (${s}).`, category);
    if (d.kind === "aborted") return new ExtractionError(`The fallback reader (Cloud Vision) did not answer within ${Math.round(this.timeoutMs / 1000)} s. Retry later, or enter the order manually.`, category);
    return new ExtractionError("Could not reach the fallback reader (Cloud Vision). Check the server's network connection.", category);
  }

  private redact(text: string): string {
    return text.split(this.apiKey).join("[REDACTED]");
  }
}

export function categoryOf(d: ProviderErrorDetails): ExtractionFailureCategory {
  const s = d.httpStatus;
  if (d.kind === "aborted") return "provider_timeout";
  if (s === null) return "network";
  if (s === 401 || s === 403) return "credentials";
  if (s === 429) return isHardQuota(d) ? "quota_exhausted" : "rate_limited";
  if (s === 400) return "invalid_request";
  if (s === 413) return "document_too_large";
  if (s === 408 || s === 504) return "provider_timeout";
  if (s === 503) return "provider_unavailable";
  return "provider_error";
}

function record(a: Attempt): ProviderAttemptRecord {
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    n: a.n,
    startedSeconds: round(a.startedSeconds),
    seconds: round(a.seconds),
    outcome: a.outcome,
    category: a.category,
    provider: CLOUD_VISION_PROVIDER,
    httpStatus: a.error?.httpStatus ?? null,
    providerStatus: a.error?.status ?? null,
    bodyKind: a.error?.bodyKind ?? null,
    errorName: a.error?.errorName ?? null,
    causeCodes: a.error?.causeCodes ?? [],
    retryAfterSeconds: a.error?.retryAfterSeconds ?? a.error?.retryDelaySeconds ?? null,
    waitSeconds: a.waitSeconds === null ? null : round(a.waitSeconds),
    stopReason: a.stopReason,
    servedModel: null,
    tokens: null,
    units: a.units ?? null,
  };
}

// ---------------------------------------------------------------------------
// Google's answer → pages of words. Only the fields read here are used; anything else in the answer is ignored.

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Pages from an `images:annotate` or `files:annotate` answer, or the error that answer stands for. */
export function parseAnswer(text: string, pdf: boolean): OcrPage[] | ExtractionError {
  let json: Json | null;
  try {
    json = obj(JSON.parse(text));
  } catch {
    json = null;
  }
  if (!json) return new ExtractionError("The fallback reader (Cloud Vision) sent an answer that could not be read.", "malformed_output");
  const imageResponses: { response: Json; page: number }[] = [];
  if (pdf) {
    const file = obj(arr(json.responses)[0]);
    if (obj(file?.error)) return imageError(obj(file!.error)!);
    arr(file?.responses).forEach((r, i) => {
      const response = obj(r);
      if (response) imageResponses.push({ response, page: num(obj(response.context)?.pageNumber) || i + 1 });
    });
  } else {
    const response = obj(arr(json.responses)[0]);
    if (response) imageResponses.push({ response, page: 1 });
  }
  if (imageResponses.length === 0) return new ExtractionError("The fallback reader (Cloud Vision) sent an empty answer.", "malformed_output");
  const pages: OcrPage[] = [];
  for (const { response, page } of imageResponses) {
    if (obj(response.error)) return imageError(obj(response.error)!);
    const annotation = obj(response.fullTextAnnotation);
    // No text found on a page is an answer (an empty page), not an error.
    for (const p of arr(annotation?.pages).map(obj)) pages.push({ page, words: wordsOf(p) });
    if (!annotation) pages.push({ page, words: [] });
  }
  return pages;
}

function imageError(e: Json): ExtractionError {
  // google.rpc.Code: 3 INVALID_ARGUMENT; others are Google's side.
  const code = num(e.code);
  return code === 3 ? new ExtractionError("The fallback reader (Cloud Vision) could not read this file (it may be damaged or not an image Google accepts).", "invalid_request") : new ExtractionError("The fallback reader (Cloud Vision) failed on this file. Retry later, or enter the order manually.", "provider_error");
}

function wordsOf(page: Json | null): OcrWord[] {
  if (!page) return [];
  const width = num(page.width);
  const height = num(page.height);
  const words: OcrWord[] = [];
  for (const block of arr(page.blocks).map(obj)) {
    for (const paragraph of arr(block?.paragraphs).map(obj)) {
      for (const word of arr(paragraph?.words).map(obj)) {
        if (!word) continue;
        const text = arr(word.symbols)
          .map((s) => obj(s)?.text)
          .filter((t): t is string => typeof t === "string")
          .join("");
        const box = boxOf(obj(word.boundingBox), width, height);
        if (!text.trim() || !box) continue;
        // A word without a confidence is treated as unsure (0): it becomes `unclear`, never trusted by default.
        words.push({ text, box, confidence: Math.max(0, Math.min(1, num(word.confidence))) });
      }
    }
  }
  return words;
}

/** Pixel vertices (images) or normalised vertices (PDF pages) → a normalised box; null when unusable. */
export function boxOf(b: Json | null, width: number, height: number): Box | null {
  const normalised = arr(b?.normalizedVertices).map(obj);
  const pixels = arr(b?.vertices).map(obj);
  const points = normalised.length ? normalised.map((v) => [num(v?.x), num(v?.y)]) : width > 0 && height > 0 ? pixels.map((v) => [num(v?.x) / width, num(v?.y) / height]) : [];
  if (points.length === 0) return null;
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const xs = points.map((p) => clamp(p[0]));
  const ys = points.map((p) => clamp(p[1]));
  const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return box[2] > box[0] && box[3] > box[1] ? box : null;
}
