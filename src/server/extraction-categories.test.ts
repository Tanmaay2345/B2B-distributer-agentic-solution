import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { EXTRACTION_FAILURE_CATEGORIES, FAILURE_POLICY, type ExtractionFailureCategory } from "@/domain/extraction-failure";
import { checkExtractionResult, fieldAt, toExtractionResult } from "@/domain/extraction-result";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { DisabledExtractor } from "./extractors/disabled";
import { GeminiExtractor, type GeminiClient } from "./extractors/gemini";
import { ExtractionError, readerFromExtractor, type Extractor, type ProviderAttemptRecord } from "./ports";
import { BatchService } from "./service";

/**
 * D-116, harness Phase 1: every failed reading carries a category, and every reader's answer is wrapped in one versioned,
 * provider-independent result. Nothing a person sees changes: the messages, retries and statuses are those of D-114/D-115.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const OUTPUT: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [{ retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [{ product_name: f("Maggi Masala 70g"), quantity: f("40"), unit: f("pcs"), selling_rate: none, discount_or_scheme: none }] }],
  unassigned_rows: [],
  document_notes: [],
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`${status}`), { status, error: body, body: JSON.stringify(body), contentType: "application/json", headers: new Headers({ "content-type": "application/json", ...headers }) });
const google = (code: number, status: string, extra: Record<string, unknown> = {}) => json(code, { error: { code, status, message: "provider text", ...extra } });
const answered = (output: unknown, status = "completed") => ({ status, output_text: typeof output === "string" ? output : JSON.stringify(output), model: "gemini-3.6-flash", usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30 } });

function gemini(create: () => Promise<unknown>, options: Partial<ConstructorParameters<typeof GeminiExtractor>[0]> = {}) {
  return new GeminiExtractor({ apiKey: "test-key", client: { interactions: { create: vi.fn(create) } } as unknown as GeminiClient, sleep: async () => {}, random: () => 0.5, ...options });
}
async function categoryOf(extractor: Extractor, bytes = PNG): Promise<ExtractionFailureCategory> {
  const error = await extractor.extract({ bytes, mimeType: "image/png" }).then(() => null, (e) => e);
  expect(error).toBeInstanceOf(ExtractionError);
  return (error as ExtractionError).category;
}

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("every Gemini failure has a category (D-116)", () => {
  const always = (error: unknown) => async () => Promise.reject(error);
  it.each<[string, () => unknown, ExtractionFailureCategory]>([
    ["503 UNAVAILABLE (Google's error)", () => google(503, "UNAVAILABLE"), "provider_unavailable"],
    ["503 without Google's error body (an HTML page)", () => Object.assign(new Error("503"), { status: 503, body: "<html>Service Unavailable</html>", error: "<html>Service Unavailable</html>", contentType: "text/html", headers: new Headers({ "retry-after": "1" }) }), "provider_unavailable"],
    ["500", () => google(500, "INTERNAL"), "provider_error"],
    ["429 rate limit", () => google(429, "RESOURCE_EXHAUSTED"), "rate_limited"],
    ["429 with a daily quota used up", () => google(429, "RESOURCE_EXHAUSTED", { details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProject", quotaValue: "250" }] }] }), "quota_exhausted"],
    ["401", () => google(401, "UNAUTHENTICATED"), "credentials"],
    ["403", () => google(403, "PERMISSION_DENIED"), "credentials"],
    ["404 model", () => google(404, "NOT_FOUND"), "model_unavailable"],
    ["400", () => google(400, "INVALID_ARGUMENT"), "invalid_request"],
    ["408", () => json(408, {}), "provider_timeout"],
    ["a connection error", () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), "network"],
  ])("%s", async (_label, error, category) => {
    expect(await categoryOf(gemini(always(error())))).toBe(category);
  });

  it.each<[string, unknown, ExtractionFailureCategory]>([
    ["stopped before finishing", answered(OUTPUT, "incomplete"), "incomplete_output"],
    ["another unfinished status", answered(OUTPUT, "failed"), "incomplete_output"],
    ["no result", { status: "completed", output_text: "" }, "malformed_output"],
    ["not JSON", answered("{not json"), "malformed_output"],
    ["wrong structure", answered({ is_sales_document: true }), "malformed_output"],
  ])("an answer that is %s", async (_label, reply, category) => {
    expect(await categoryOf(gemini(async () => reply))).toBe(category);
  });

  it("no key, a file over the inline limit, a reader turned off", async () => {
    expect(await categoryOf(new GeminiExtractor({ apiKey: "" }))).toBe("not_configured");
    expect(await categoryOf(gemini(async () => answered(OUTPUT)), new Uint8Array(16 * 1024 * 1024))).toBe("document_too_large");
    expect(await categoryOf(new DisabledExtractor())).toBe("not_configured");
  });

  it("no answer within the time limit: a timeout, or an overload when Google had answered 503 first", async () => {
    vi.useFakeTimers();
    const hang = () => new Promise(() => {});
    const silent = gemini(hang, { now: () => Date.now() }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(((await silent) as ExtractionError).category).toBe("provider_timeout");

    let n = 0;
    const busyThenSilent = gemini(() => (++n === 1 ? Promise.reject(google(503, "UNAVAILABLE")) : hang()), { now: () => Date.now() }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(120_001);
    const error = (await busyThenSilent) as ExtractionError;
    expect(error.category).toBe("provider_overloaded_timeout");
    expect(error.message).toMatch(/is overloaded at Google/); // the message is the one people already see
  });

  it("the messages people see are unchanged by the categories", async () => {
    const error = await gemini(async () => Promise.reject(google(503, "UNAVAILABLE"))).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toBe("Gemini is temporarily unavailable (503): the model is busy at Google (high demand). Nothing was read. Retry in a few minutes, or enter the order manually.");
  });
});

describe("what each category allows (D-116 policy table, not used for routing yet)", () => {
  it("every category has a policy", () => {
    expect(Object.keys(FAILURE_POLICY).sort()).toEqual([...EXTRACTION_FAILURE_CATEGORIES].sort());
  });
  it("only provider-side failures may fall back to another reader", () => {
    const eligible = EXTRACTION_FAILURE_CATEGORIES.filter((c) => FAILURE_POLICY[c].fallbackEligible).sort();
    expect(eligible).toEqual(["network", "provider_error", "provider_overloaded_timeout", "provider_timeout", "provider_unavailable", "quota_exhausted", "rate_limited"]);
    for (const c of ["not_a_sales_document", "limit_refused", "limits_unavailable", "credentials", "model_unavailable", "not_configured", "invalid_request", "malformed_output", "unknown"] as const) {
      expect(FAILURE_POLICY[c].fallbackEligible).toBe(false);
    }
  });
});

describe("the failure category is in the audit trail; nothing else about the failure changes", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "categories-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const failedEvent = async (extractor: Extractor) => {
    const s = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo: new JsonFileRepository(path.join(dir, "db.json")), extractor }).forActor({ userId: "u", orgId: "o" });
    const b = await s.upload({ bytes: PNG, originalName: "slip.png" });
    await s.startReading(b.id, { allowPaid: true }).then((r) => r.finish());
    const view = await s.view(b.id);
    const event = ((await s.audit(b.id)) as { action: string; after: Record<string, unknown> }[]).find((e) => e.action === "extraction_failed")!;
    return { view, event };
  };

  it("a 503 reading: provider_unavailable, the same message and status as before", async () => {
    const { view, event } = await failedEvent(gemini(async () => Promise.reject(google(503, "UNAVAILABLE"))));
    expect(view.batch.status).toBe("extraction_failed");
    expect(event.after).toMatchObject({ provider: "gemini", category: "provider_unavailable", error: view.batch.extraction!.error });
  });
  it("not a sales document: a content judgement, not a provider failure", async () => {
    const { event } = await failedEvent({ provider: "other-reader", model: "x", demo: false, extract: async () => ({ ...OUTPUT, is_sales_document: false }) });
    expect(event.after.category).toBe("not_a_sales_document");
  });
  it("a malformed answer from any reader: malformed_output", async () => {
    const { event } = await failedEvent({ provider: "other-reader", model: "x", demo: false, extract: async () => ({ nope: true }) as unknown as ExtractionOutput });
    expect(event.after.category).toBe("malformed_output");
  });
  it("an unexpected crash in a reader: unknown", async () => {
    const { event } = await failedEvent({ provider: "other-reader", model: "x", demo: false, extract: async () => Promise.reject(new RangeError("boom")) });
    expect(event.after).toMatchObject({ category: "unknown", error: "Extraction failed unexpectedly. Please retry or enter the order manually." });
  });
});

describe("one versioned result for every reader (D-116)", () => {
  it("today's extractor through the reader interface: its answer unchanged, with who read it, the model that answered and the attempts", async () => {
    const reported: ProviderAttemptRecord[][] = [];
    const reader = readerFromExtractor(gemini(async () => answered(OUTPUT)));
    const result = await reader.read({ bytes: PNG, mimeType: "image/png", onAttempts: (a) => reported.push(a) });
    expect(result).toMatchObject({ schemaVersion: 1, source: { kind: "multimodal_model", provider: "gemini", servedModel: "gemini-3.6-flash" } });
    expect(result.output).toEqual(OUTPUT);
    expect(result.attempts).toHaveLength(1);
    expect(reported).toHaveLength(1); // the caller still receives the attempts (D-114)
    expect(checkExtractionResult(result).ok).toBe(true);
  });

  it("an OCR-style result with evidence: each value points at the place it was read, with the reader's confidence", () => {
    const result = toExtractionResult(OUTPUT, { kind: "ocr", provider: "ocr-test", model: null, servedModel: null }, [], {
      fields: [
        { path: "/retailer_groups/0/retailer_name", page: 1, box: [0.08, 0.1, 0.52, 0.14], confidence: 0.97, text: "1. Raju General Store" },
        { path: "/retailer_groups/0/rows/0/quantity", page: 1, box: [0.7, 0.18, 0.76, 0.21], confidence: 0.62, text: "40" },
      ],
    });
    expect(checkExtractionResult(result)).toEqual({ ok: true, result });
    expect(fieldAt(OUTPUT, "/retailer_groups/0/rows/0/quantity")?.value).toBe("40");
  });

  it("evidence that points at nothing, a box out of order, or confidence above 1 is rejected, never repaired", () => {
    const ocr = { kind: "ocr" as const, provider: "ocr-test", model: null, servedModel: null };
    const e = (over: Record<string, unknown>) => toExtractionResult(OUTPUT, ocr, [], { fields: [{ path: "/retailer_groups/0/retailer_name", page: 1, box: [0.1, 0.1, 0.2, 0.2], confidence: 0.9, text: "x", ...over } as never] });
    expect(checkExtractionResult(e({ path: "/retailer_groups/3/retailer_name" }))).toEqual({ ok: false, problem: "evidence" });
    expect(checkExtractionResult(e({ box: [0.5, 0.1, 0.2, 0.2] }))).toEqual({ ok: false, problem: "evidence" });
    expect(checkExtractionResult(e({ confidence: 1.4 }))).toEqual({ ok: false, problem: "evidence" });
  });

  it("an unknown version or a broken answer is a structure problem", () => {
    const good = toExtractionResult(OUTPUT, { kind: "multimodal_model", provider: "gemini", model: "m", servedModel: null });
    expect(checkExtractionResult({ ...good, schemaVersion: 2 })).toEqual({ ok: false, problem: "structure" });
    expect(checkExtractionResult({ ...good, output: { ...OUTPUT, retailer_groups: "x" } })).toEqual({ ok: false, problem: "structure" });
  });
});
