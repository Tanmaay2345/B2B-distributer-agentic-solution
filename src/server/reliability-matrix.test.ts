import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractionOutput } from "@/domain/extraction";
import { fieldLevelReport } from "@/eval/report";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { GeminiExtractor, type GeminiClient } from "./extractors/gemini";
import type { Extractor } from "./ports";
import { BatchService } from "./service";

/**
 * D-119, Phase 4: the extraction reliability matrix. Every scenario is DETERMINISTIC and MOCKED: a fake Gemini client
 * (the real adapter, retry and error code around it), a fake backup reader, the local store. Nothing here calls a
 * provider, so nothing here measures real provider quality or availability. Scenarios already covered in depth
 * elsewhere are run here once at service level and named with the file that covers them fully.
 */

const f = (value: string) => ({ status: "present" as const, value, raw: value });
const none = { status: "missing" as const, value: null, raw: null };
const row = (product: string, qty: string, unit = "pcs") => ({ product_name: f(product), quantity: f(qty), unit: f(unit), selling_rate: none, discount_or_scheme: none });
/** The answer key: two retailers, three lines. */
const KEY: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("Raju General Store"), delivery_date_or_instructions: none, rows: [row("Maggi Masala 70g", "40"), row("Parle-G 100g", "24")] },
    { retailer_name: f("Patel Kirana Store"), delivery_date_or_instructions: none, rows: [row("Tata Salt 1kg", "10", "kg")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const ANITA = { userId: "anita", orgId: "org-a" };
const PNG = (n = 0) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const headers = (h: Record<string, string> = {}) => new Headers({ "content-type": "application/json", ...h });
const google = (code: number, status: string, extra: Record<string, unknown> = {}, h: Record<string, string> = {}) =>
  Object.assign(new Error(`${code}`), { status: code, error: { error: { code, status, message: "provider text test-key", ...extra } }, body: "{}", contentType: "application/json", headers: headers(h) });
const network = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
const answered = (output: unknown = KEY, status = "completed") => ({ status, output_text: typeof output === "string" ? output : JSON.stringify(output), model: "gemini-3.6-flash", usage: { total_input_tokens: 1900, total_output_tokens: 1200, total_tokens: 6100 } });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "reliability-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Gemini answering each request from the script in turn (the last entry repeats). */
function scripted(script: (() => unknown)[], options: Partial<ConstructorParameters<typeof GeminiExtractor>[0]> = {}) {
  let calls = 0;
  const create = async () => {
    const step = script[Math.min(calls++, script.length - 1)]();
    if (step instanceof Error) throw step;
    if (step === "hang") return new Promise(() => {});
    return step;
  };
  const extractor = new GeminiExtractor({ apiKey: "test-key", model: "gemini-3.5-flash", client: { interactions: { create } } as unknown as GeminiClient, sleep: async () => {}, random: () => 0.5, ...options });
  return { extractor, calls: () => calls };
}

function service(extractor: Extractor, fallbackExtractor?: Extractor) {
  const repo = new JsonFileRepository(path.join(dir, "db.json"));
  const s = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, sleep: async () => {}, ...(fallbackExtractor ? { fallbackExtractor } : {}) }).forActor(ANITA);
  return { s, repo };
}

type Reading = { provider: string; model: string; servedModel: string | null; attempts: { n: number; outcome: string; category: string | null; httpStatus: number | null; provider?: string }[]; validation: { outcome: string; problem: string | null }; durationSeconds: number | null; cost: { usd: number } | null; fallbackFrom?: { provider: string; category: string } };
async function read(s: ReturnType<BatchService["forActor"]>, n = 0) {
  const b = await s.upload({ bytes: PNG(n), originalName: `slip-${n}.png` });
  await (await s.startReading(b.id, { allowPaid: true })).finish();
  const events = (await s.audit(b.id)) as { action: string; after: Record<string, unknown> & { reading?: Reading } }[];
  const failed = events.find((e) => e.action === "extraction_failed");
  const understood = events.find((e) => e.action === "document_understood");
  const view = await s.view(b.id);
  return { id: b.id, view, failed: failed?.after as (Reading & { category: string; error: string }) | undefined, reading: understood?.after.reading, events };
}

describe("A. provider availability failures (mocked Gemini, real adapter)", () => {
  it.each<[string, (() => unknown)[], string, number]>([
    ["503 service unavailable, every attempt", [() => google(503, "UNAVAILABLE")], "provider_unavailable", 3],
    ["429 rate limit, every attempt", [() => google(429, "RESOURCE_EXHAUSTED")], "rate_limited", 3],
    ["429 daily quota used up (not retried)", [() => google(429, "RESOURCE_EXHAUSTED", { details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProject", quotaValue: "250" }] }] })], "quota_exhausted", 1],
    ["500 internal error, every attempt", [() => google(500, "INTERNAL")], "provider_error", 3],
    ["network interruption, every attempt", [network], "network", 3],
    ["invalid credentials (not retried)", [() => google(401, "UNAUTHENTICATED")], "credentials", 1],
    ["malformed request (not retried)", [() => google(400, "INVALID_ARGUMENT")], "invalid_request", 1],
    ["empty answer (not retried)", [() => ({ status: "completed", output_text: "" })], "malformed_output", 1],
    ["incomplete answer (not retried)", [() => answered(KEY, "incomplete")], "incomplete_output", 1],
  ])("%s: the document fails with its category, every request audited, nothing saved, retry offered", async (_label, script, category, requests) => {
    const { extractor, calls } = scripted(script);
    const { s } = service(extractor);
    const { view, failed, events } = await read(s);
    expect(calls()).toBe(requests);
    expect(view.batch.status).toBe("extraction_failed");
    expect(view.batch.review).toBeNull();
    expect(view.orders).toEqual([]);
    expect(view.canRetryExtraction).toBe(true);
    expect(failed).toMatchObject({ provider: "gemini", model: "gemini-3.5-flash", category });
    expect(failed!.attempts).toHaveLength(requests);
    expect(failed!.attempts.at(-1)).toMatchObject({ n: requests });
    if (category !== "malformed_output" && category !== "incomplete_output") expect(failed!.attempts.every((a) => a.category === category)).toBe(true);
    expect(failed!.validation.outcome).toBe(category === "malformed_output" ? "rejected" : "not_reached");
    expect(typeof failed!.durationSeconds).toBe("number");
    expect(JSON.stringify(events)).not.toContain("test-key");
    // Google's own text is kept out of the audit, except for 400, where it names the bad field (D-047; key removed).
    if (category !== "invalid_request") expect(JSON.stringify(events)).not.toContain("provider text");
  });

  it("a request that never answers: stopped at the time limit as a timeout, one request", async () => {
    const { extractor, calls } = scripted([() => "hang"], { timeoutMs: 150 }); // a short real limit (Production: 120 s)
    const { s } = service(extractor);
    const { failed } = await read(s);
    expect(calls()).toBe(1);
    expect(failed).toMatchObject({ category: "provider_timeout", attempts: [{ outcome: "timed_out", category: "provider_timeout" }] });
  });
});

describe("C. retries and recovery (mocked)", () => {
  it("first attempt fails (503), the second succeeds: saved for review, both attempts audited, cost estimated", async () => {
    const { extractor, calls } = scripted([() => google(503, "UNAVAILABLE"), () => answered()]);
    const { s } = service(extractor);
    const { view, reading } = await read(s);
    expect(calls()).toBe(2);
    expect(view.batch.status).toBe("in_review");
    expect(reading).toMatchObject({ provider: "gemini", model: "gemini-3.5-flash", servedModel: "gemini-3.6-flash", validation: { outcome: "accepted", problem: null } });
    expect(reading!.attempts.map((a) => [a.n, a.outcome, a.category])).toEqual([[1, "error", "provider_unavailable"], [2, "answered", null]]);
    // 1,900 input tokens; billed output = total − input = 4,200 (thinking counts as output) at $0.75 / $3.75 per million.
    expect(reading!.cost!.usd).toBeCloseTo((1900 * 0.75 + 4200 * 3.75) / 1e6, 6);
  });

  it("several temporary failures (503, 500), then success within the limit", async () => {
    const { extractor, calls } = scripted([() => google(503, "UNAVAILABLE"), () => google(500, "INTERNAL"), () => answered()]);
    const { s } = service(extractor);
    const { view, reading } = await read(s);
    expect(calls()).toBe(3);
    expect(view.batch.status).toBe("in_review");
    expect(reading!.attempts.map((a) => a.category)).toEqual(["provider_unavailable", "provider_error", null]);
  });

  it("Retry-After is respected for the wait", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const { extractor } = scripted([() => google(429, "RESOURCE_EXHAUSTED", {}, { "retry-after": "7" }), () => answered()], { sleep });
    const { s } = service(extractor);
    await read(s);
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it("all permitted attempts fail, then a person retries the document and it succeeds", async () => {
    let up = false;
    const { extractor } = scripted([() => (up ? answered() : google(503, "UNAVAILABLE"))]);
    const { s } = service(extractor);
    const first = await read(s);
    expect(first.view.batch.status).toBe("extraction_failed");
    up = true;
    await (await s.startReading(first.id, { allowPaid: true })).finish(); // the explicit Retry
    expect((await s.view(first.id)).batch.status).toBe("in_review");
  });

  it("duplicate requests for the same document: the second is refused while the first reads (no second paid read)", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const slow: Extractor = { provider: "test-reader", model: "t", demo: false, extract: async () => (calls++, await held, KEY) };
    const { s } = service(slow);
    const b = await s.upload({ bytes: PNG(), originalName: "slip.png" });
    const done = (await s.startReading(b.id, { allowPaid: true })).finish();
    await expect(s.startReading(b.id, { allowPaid: true })).rejects.toMatchObject({ code: "INVALID_STATE" });
    release();
    await done;
    expect(calls).toBe(1);
  });

  // Covered in depth elsewhere (named here so the matrix is complete):
  //   worker crash during extraction                    → src/server/jobs/scheduler.test.ts, jobs.test.ts
  //   crash after Gemini answered, before it was recorded → src/server/jobs/scheduler.test.ts (one more read, bounded)
  //   database save fails after a successful extraction → src/server/reading-claims.test.ts (D-115, retried 3×)
  //   stale or concurrent workers, duplicate claims     → src/server/jobs/jobs.test.ts, adapters/jobs-postgres.test.ts
});

describe("B. extraction quality (scored against the answer key, plus what the app flags)", () => {
  const variant = (change: (o: ExtractionOutput) => void) => {
    const o = structuredClone(KEY);
    change(o);
    return o;
  };
  it.each<[string, (o: ExtractionOutput) => void, string]>([
    ["a wrong retailer name", (o) => (o.retailer_groups[1].retailer_name = f("Patil Kirana Store")), "retailerName:wrong"],
    ["a wrong product", (o) => (o.retailer_groups[0].rows[1].product_name = f("Parle-G 200g")), "productName:wrong"],
    ["a wrong quantity", (o) => (o.retailer_groups[0].rows[0].quantity = f("4")), "quantity:wrong"],
    ["a wrong unit", (o) => (o.retailer_groups[1].rows[0].unit = f("pcs")), "unit:wrong"],
    ["a missing product", (o) => o.retailer_groups[0].rows.pop(), "missing_line"],
    ["a duplicate product", (o) => o.retailer_groups[0].rows.push(row("Maggi Masala 70g", "40")), "extra_line"],
    ["a product under the wrong retailer", (o) => o.retailer_groups[1].rows.push(o.retailer_groups[0].rows.pop()!), "wrong_store"],
  ])("%s is reported", (_label, change, expected) => {
    const report = fieldLevelReport(variant(change), KEY);
    const [field, outcome] = expected.split(":");
    if (outcome) expect(report.fields[field as "retailerName"][outcome as "wrong"]).toBe(1);
    else expect(report.findings.map((x) => x.outcome)).toContain(field);
  });

  it("retailer names with list numbering are read clean (D-111) and score as correct", () => {
    const numbered = variant((o) => {
      o.retailer_groups[0].retailer_name = { status: "present", value: "1. Raju General Store", raw: "1. Raju General Store" };
      o.retailer_groups[1].retailer_name = { status: "present", value: "2) Patel Kirana Store", raw: "2) Patel Kirana Store" };
    });
    expect(fieldLevelReport(numbered, KEY).fields.retailerName.correct).toBe(2);
  });

  it("a duplicate line read by Gemini is saved for review with a warning, never merged or dropped", async () => {
    const { extractor } = scripted([() => answered(variant((o) => o.retailer_groups[0].rows.push(row("Maggi Masala 70g", "40"))))]);
    const { s } = service(extractor);
    const { view } = await read(s);
    expect(view.batch.review!.rows).toHaveLength(4);
    expect(view.issues.map((i) => i.code)).toContain("DUPLICATE_PRODUCT_ROW");
    expect(view.orders).toEqual([]);
  });

  it("incomplete or malformed JSON is rejected by validation: nothing saved", async () => {
    const { extractor } = scripted([() => answered('{"is_sales_document": true, "retailer_groups": [')]);
    const { s } = service(extractor);
    const { view, failed } = await read(s);
    expect(view.batch.review).toBeNull();
    expect(failed).toMatchObject({ category: "malformed_output", validation: { outcome: "rejected", problem: "structure" } });
  });
});

describe("D. controlled fallback to a backup reader (fake second provider, off unless configured)", () => {
  const backup = (output: unknown = KEY) => {
    let calls = 0;
    const extractor: Extractor = { provider: "backup-reader", model: "b-1", demo: false, extract: async () => (calls++, output as ExtractionOutput) };
    return { extractor, calls: () => calls };
  };

  it("not configured (the default): a Gemini outage fails the document; no other reader is called", async () => {
    const { extractor } = scripted([() => google(503, "UNAVAILABLE")]);
    const { s } = service(extractor);
    expect((await read(s)).view.batch.status).toBe("extraction_failed");
  });

  it("Gemini unavailable after its retries: the backup reads once; validated, flagged for review, never approved", async () => {
    const primary = scripted([() => google(503, "UNAVAILABLE")]);
    const second = backup();
    const { s } = service(primary.extractor, second.extractor);
    const { view, reading } = await read(s);
    expect(primary.calls()).toBe(3);
    expect(second.calls()).toBe(1);
    expect(view.batch.status).toBe("in_review");
    expect(view.batch.extraction).toMatchObject({ provider: "backup-reader", model: "b-1", fallbackFrom: { provider: "gemini", category: "provider_unavailable" } });
    expect(view.issues[0]).toMatchObject({ code: "READ_BY_BACKUP_READER", severity: "warning" });
    expect(reading).toMatchObject({ provider: "backup-reader", fallbackFrom: { provider: "gemini", category: "provider_unavailable" }, validation: { outcome: "accepted" } });
    expect(reading!.attempts.map((a) => [a.n, a.provider, a.outcome])).toEqual([[1, "gemini", "error"], [2, "gemini", "error"], [3, "gemini", "error"]]);
    expect(view.orders).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ["invalid credentials (a configuration fault)", () => google(401, "UNAUTHENTICATED")],
    ["a malformed request", () => google(400, "INVALID_ARGUMENT")],
    ["an answer that failed validation", () => answered({ is_sales_document: true })],
    ["\"not a sales document\" (a content judgement)", () => answered({ ...KEY, is_sales_document: false })],
  ])("no fallback after %s: the backup is not called", async (_label, failure) => {
    const primary = scripted([failure]);
    const second = backup();
    const { s } = service(primary.extractor, second.extractor);
    const { view } = await read(s);
    expect(second.calls()).toBe(0);
    expect(view.batch.status).toBe("extraction_failed");
  });

  it("Gemini answered: the backup never runs, so two providers' answers can never be merged", async () => {
    const primary = scripted([() => answered()]);
    const second = backup({ ...KEY, document_notes: ["backup's own answer"] });
    const { s } = service(primary.extractor, second.extractor);
    const { view } = await read(s);
    expect(second.calls()).toBe(0);
    expect(view.batch.extraction!.provider).toBe("gemini");
    expect(view.batch.review!.documentNotes).toEqual([]);
  });

  it("the backup's answer goes through the same validation: a malformed backup answer saves nothing", async () => {
    const primary = scripted([() => google(503, "UNAVAILABLE")]);
    const second = backup({ is_sales_document: true, retailer_groups: [{ retailer_name: "x" }] });
    const { s } = service(primary.extractor, second.extractor);
    const { view, failed } = await read(s);
    expect(view.batch.review).toBeNull();
    expect(failed).toMatchObject({ category: "malformed_output", validation: { outcome: "rejected" } });
  });

  it("both readers fail: the document fails, every request of both is audited with its reader", async () => {
    const primary = scripted([() => google(503, "UNAVAILABLE")]);
    const second: Extractor = { provider: "backup-reader", model: "b-1", demo: false, extract: async () => Promise.reject(Object.assign(new Error("x"), { status: 503 })) };
    const { s } = service(primary.extractor, second);
    const { view, failed } = await read(s);
    expect(view.batch.status).toBe("extraction_failed");
    expect(failed!.attempts.map((a) => a.provider)).toEqual(["gemini", "gemini", "gemini"]);
    expect(view.canRetryExtraction).toBe(true);
  });

  it("two readings of copies of the same slip by different readers stay two documents for review: nothing is merged across them", async () => {
    const primaryUp = scripted([() => answered()]);
    const a = service(primaryUp.extractor);
    const first = await read(a.s, 1);
    const primaryDown = scripted([() => google(503, "UNAVAILABLE")]);
    const differing = backup(structuredClone({ ...KEY, retailer_groups: [{ ...KEY.retailer_groups[0], rows: [row("Maggi Masala 70g", "4")] }, KEY.retailer_groups[1]] }));
    const b = service(primaryDown.extractor, differing.extractor);
    const second = await read(b.s, 2);
    expect((await b.s.view(first.id)).batch.review!.rows.find((r) => r.productName.value === "Maggi Masala 70g")!.quantity.value).toBe(40);
    expect(second.view.batch.review!.rows.find((r) => r.productName.value === "Maggi Masala 70g")!.quantity.value).toBe(4);
    expect(second.view.issues.map((i) => i.code)).toContain("READ_BY_BACKUP_READER");
    expect((await b.s.orders()).orders).toEqual([]); // neither is approved without a person
  });
});

describe("E. the backup reader is off unless explicitly configured (D-119 review)", () => {
  it("unset, disabled, or the same provider as the primary: no backup reader", async () => {
    const { fallbackExtractorConfig } = await import("./container");
    expect(fallbackExtractorConfig({ EXTRACTION_PROVIDER: "gemini" } as unknown as NodeJS.ProcessEnv)).toEqual({});
    expect(fallbackExtractorConfig({ EXTRACTION_PROVIDER: "gemini", EXTRACTION_FALLBACK_PROVIDER: " " } as unknown as NodeJS.ProcessEnv)).toEqual({});
    expect(fallbackExtractorConfig({ EXTRACTION_PROVIDER: "gemini", EXTRACTION_FALLBACK_PROVIDER: "disabled" } as unknown as NodeJS.ProcessEnv)).toEqual({});
    expect(fallbackExtractorConfig({ EXTRACTION_PROVIDER: "gemini", EXTRACTION_FALLBACK_PROVIDER: "gemini" } as unknown as NodeJS.ProcessEnv)).toEqual({});
    expect(fallbackExtractorConfig({ EXTRACTION_PROVIDER: "gemini", EXTRACTION_FALLBACK_PROVIDER: "synthetic" } as unknown as NodeJS.ProcessEnv).fallbackExtractor?.provider).toBe("synthetic");
  });

  it("a backup answer that fails validation is reported under the backup reader's name", async () => {
    const primary = scripted([() => google(503, "UNAVAILABLE")]);
    const broken: Extractor = { provider: "backup-reader", model: "b-1", demo: false, extract: async () => ({ is_sales_document: true }) as unknown as ExtractionOutput };
    const { s } = service(primary.extractor, broken);
    const { view } = await read(s);
    expect(view.batch.extraction!.error).toMatch(/^The backup-reader reading did not match the expected structure/);
  });
});
