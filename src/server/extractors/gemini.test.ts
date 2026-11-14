import { ApiError } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtractionOutputSchema } from "@/domain/extraction";
import { toReviewState } from "@/domain/extraction";
import { expectedOutput, loadCases } from "@/eval/synthetic";
import { createExtractor } from "../container";
import { ExtractionError } from "../ports";
import { DEFAULT_GEMINI_MODEL, GEMINI_MAX_OUTPUT_TOKENS, GEMINI_RESPONSE_SCHEMA, GeminiExtractor, nearOutputCap, type GeminiClient } from "./gemini";

/**
 * Gemini adapter tests. Every test uses a fake client: no network, no API key,
 * no charges. The fake key below is not a real credential.
 */
const FAKE_KEY = "fake-test-key-0000";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const multiStore = expectedOutput(loadCases().find((c) => c.id === "s02-three-stores")!);
const withUnclear = expectedOutput(loadCases().find((c) => c.id === "s04-missing-and-unclear")!);

function fake(result: { status: string; output_text?: string; usage?: Record<string, number> } | Error) {
  const create = vi.fn(async (_params: Record<string, unknown>) => {
    if (result instanceof Error) throw result;
    return result;
  });
  return { client: { interactions: { create } } as GeminiClient, create };
}

afterEach(() => vi.unstubAllEnvs());

describe("Gemini adapter: configuration", () => {
  it("refuses to run without GEMINI_API_KEY and never constructs a client", async () => {
    const extractor = new GeminiExtractor({ apiKey: "" });
    await expect(extractor.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/GEMINI_API_KEY is not set/);
  });

  it("uses gemini-3.8-flash by default and a valid configured model otherwise", () => {
    expect(new GeminiExtractor({ apiKey: FAKE_KEY }).model).toBe(DEFAULT_GEMINI_MODEL);
    expect(new GeminiExtractor({ apiKey: FAKE_KEY, model: "gemini-4-argon" }).model).toBe("gemini-4-argon");
    expect(() => new GeminiExtractor({ apiKey: FAKE_KEY, model: "gpt-x; rm -rf" })).toThrow(/not a valid Gemini model id/);
  });

  it("is selected only by explicit EXTRACTION_PROVIDER=gemini; the default stays disabled", async () => {
    vi.stubEnv("EXTRACTION_PROVIDER", "");
    expect(createExtractor().provider).toBe("disabled");
    vi.stubEnv("GEMINI_API_KEY", "");
    const gemini = createExtractor("gemini");
    expect(gemini.provider).toBe("gemini");
    await expect(gemini.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toBeInstanceOf(ExtractionError);
  });
});

describe("Gemini adapter: request", () => {
  it("sends the image inline with the JSON schema, the shared rules and store:false", async () => {
    const { client, create } = fake({ status: "completed", output_text: JSON.stringify(multiStore) });
    await new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: PNG, mimeType: "image/png" });
    const params = create.mock.calls[0][0] as Record<string, any>;
    expect(params.model).toBe("gemini-3.8-flash");
    expect(params.store).toBe(false);
    expect(params.system_instruction).toMatch(/Never fill a gap with a guess/);
    expect(params.response_format).toEqual({ type: "text", mime_type: "application/json", schema: GEMINI_RESPONSE_SCHEMA });
    expect(params.input[1]).toEqual({ type: "image", data: Buffer.from(PNG).toString("base64"), mime_type: "image/png" });
    expect(JSON.stringify(params)).not.toContain(FAKE_KEY);
  });

  it("sends PDFs as document input", async () => {
    const { client, create } = fake({ status: "completed", output_text: JSON.stringify(multiStore) });
    await new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), mimeType: "application/pdf" });
    expect((create.mock.calls[0][0] as any).input[1]).toMatchObject({ type: "document", mime_type: "application/pdf" });
  });

  it("refuses files that exceed the 20 MB inline request limit before calling Gemini", async () => {
    const { client, create } = fake({ status: "completed", output_text: "{}" });
    const big = new Uint8Array(15 * 1024 * 1024); // ~20 MB once base64-encoded
    await expect(new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: big, mimeType: "application/pdf" })).rejects.toThrow(/too large/);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("Gemini adapter: output handling", () => {
  it("keeps separate retailer groups and their rows", async () => {
    const { client } = fake({ status: "completed", output_text: JSON.stringify(multiStore) });
    const out = await new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: PNG, mimeType: "image/png" });
    expect(out.retailer_groups.map((g) => g.retailer_name.value)).toEqual(["Annapurna Stores", "Raju General Store", "New Bharat Kirana"]);
    expect(out.retailer_groups.map((g) => g.rows.length)).toEqual([2, 3, 1]);
  });

  it("preserves unclear, missing and not-applicable values instead of filling them", async () => {
    const { client } = fake({ status: "completed", output_text: JSON.stringify(withUnclear) });
    const out = await new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: PNG, mimeType: "image/png" });
    const review = toReviewState(out, (() => { let n = 0; return () => `id${++n}`; })());
    const oil = review.rows.find((r) => r.productName.value === "Fortune Oil 1L")!;
    expect(oil.quantity).toMatchObject({ status: "unclear", value: null, raw: "1?" });
    expect(oil.discountOrScheme.status).toBe("not_applicable");
    expect(review.rows.find((r) => r.productName.value === "Sunfeast Yippee 60g")!.unit.status).toBe("missing");
  });

  it.each([
    ["not JSON", { status: "completed", output_text: "Here are the orders: ..." }, /not valid JSON/],
    ["wrong structure", { status: "completed", output_text: JSON.stringify({ retailers: [] }) }, /expected structure/],
    ["invented status value", { status: "completed", output_text: JSON.stringify({ ...multiStore, retailer_groups: [{ ...multiStore.retailer_groups[0], retailer_name: { status: "guessed", value: "X", raw: null } }] }) }, /expected structure/],
    ["empty output", { status: "completed" }, /no result/],
    ["incomplete", { status: "incomplete" }, /cut off/],
    ["failed", { status: "failed" }, /did not complete/],
  ])("rejects %s output without passing anything to review", async (_label, result, message) => {
    const { client } = fake(result as { status: string; output_text?: string });
    await expect(new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(message);
  });
});

describe("Gemini adapter: usage", () => {
  it("records token usage for cost measurement, even when the output is rejected", async () => {
    const usage = { total_input_tokens: 1800, total_output_tokens: 900, total_thought_tokens: 1200, total_tokens: 3900 };
    const good = fake({ status: "completed", output_text: JSON.stringify(multiStore), usage });
    const ok = new GeminiExtractor({ apiKey: FAKE_KEY, client: good.client });
    await ok.extract({ bytes: PNG, mimeType: "image/png" });
    expect(ok.lastUsage).toEqual({ inputTokens: 1800, outputTokens: 900, thoughtTokens: 1200, totalTokens: 3900 });

    const bad = new GeminiExtractor({ apiKey: FAKE_KEY, client: fake({ status: "completed", output_text: "nope", usage }).client });
    await expect(bad.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow();
    expect(bad.lastUsage?.totalTokens).toBe(3900);
  });
});

describe("Gemini adapter: API errors", () => {
  it.each([
    [401, /rejected the server's credentials/],
    [403, /rejected the server's credentials/],
    [429, /rate limit or quota/],
    [500, /temporarily unavailable \(500\)/],
    [400, /could not process this request/],
  ])("maps HTTP %i to a safe message that never contains the key", async (status, message) => {
    const { client } = fake(new ApiError({ status, message: `request with key ${FAKE_KEY} failed` }));
    const error = await new GeminiExtractor({ apiKey: FAKE_KEY, client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error.message).toMatch(message);
    expect(error.message).not.toContain(FAKE_KEY);
  });

  it("maps network failures to a generic message and redacts the key from logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = fake(new TypeError(`fetch failed for ${FAKE_KEY}`));
    const error = await new GeminiExtractor({ apiKey: FAKE_KEY, client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/Could not reach Gemini/);
    expect(JSON.stringify(log.mock.calls)).not.toContain(FAKE_KEY);
    log.mockRestore();
  });
});

describe("Gemini response schema", () => {
  /** Collects every property path of a JSON schema / zod-generated schema. */
  function paths(schema: any, prefix = ""): string[] {
    if (!schema || typeof schema !== "object") return [];
    const node = schema.items ?? schema;
    if (!node.properties) return [];
    return Object.entries(node.properties).flatMap(([k, v]) => [`${prefix}${k}`, ...paths(v, `${prefix}${k}.`)]);
  }

  it("has exactly the same fields as the domain's ExtractionOutputSchema", async () => {
    const { toJSONSchema } = await import("zod");
    expect(paths(GEMINI_RESPONSE_SCHEMA).sort()).toEqual(paths(toJSONSchema(ExtractionOutputSchema)).sort());
  });

  it("uses only JSON Schema features Gemini documents as supported", () => {
    const allowed = new Set(["type", "properties", "required", "additionalProperties", "items", "enum"]);
    const walk = (s: any): void => {
      for (const [k, v] of Object.entries(s)) {
        if (k === "properties") Object.values(v as object).forEach(walk);
        else {
          expect(allowed.has(k)).toBe(true);
          if (k === "items") walk(v);
        }
      }
    };
    walk(GEMINI_RESPONSE_SCHEMA);
  });
});

describe("Gemini adapter: unusable answers fail safely (never guessed)", () => {
  it.each([
    ["invalid JSON", { status: "completed", output_text: "{not json" }, /not valid JSON/],
    ["a schema mismatch", { status: "completed", output_text: JSON.stringify({ is_sales_document: true, retailer_groups: "Sharma" }) }, /did not match the expected structure/],
    ["an incomplete answer", { status: "incomplete" }, /cut off/],
    ["an empty answer", { status: "completed", output_text: "" }, /returned no result/],
    ["an unexpected status", { status: "failed" }, /did not complete the extraction/],
  ])("rejects %s as a retryable extraction failure", async (_name, result, message) => {
    const { client } = fake(result);
    const error = await new GeminiExtractor({ apiKey: FAKE_KEY, client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error.message).toMatch(message);
  });

  it("D-135: a reply cut at the output limit is reported as too long, not as malformed, even when marked completed", async () => {
    const full = JSON.stringify(multiStore);
    const nearCap = { total_input_tokens: 2_000, total_output_tokens: 14_900, total_thought_tokens: 900, total_tokens: 17_800 };
    const read = (result: Parameters<typeof fake>[0]) => new GeminiExtractor({ apiKey: FAKE_KEY, client: fake(result).client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    // Cut mid-JSON at the limit: truncation.
    for (const status of ["completed", "incomplete", "budget_exceeded"]) {
      const error = await read({ status, output_text: full.slice(0, full.length / 2), usage: nearCap });
      expect(error).toMatchObject({ category: "incomplete_output" });
      expect(error.message).toMatch(/more lines than one reading can return.*Split it/);
    }
    // Parses but cut at a field boundary (schema fails) at the limit: also truncation.
    const error = await read({ status: "completed", output_text: JSON.stringify({ is_sales_document: true }), usage: nearCap });
    expect(error).toMatchObject({ category: "incomplete_output" });
    // The same bad reply far below the limit stays malformed: a short garbled answer is not a long document.
    const small = { total_output_tokens: 1_500, total_thought_tokens: 700 };
    expect(await read({ status: "completed", output_text: full.slice(0, 40), usage: small })).toMatchObject({ category: "malformed_output" });
    expect(await read({ status: "completed", output_text: full.slice(0, 40) })).toMatchObject({ category: "malformed_output" });
    // A complete, valid reply that happens to be near the limit is accepted as it is.
    expect(await read({ status: "completed", output_text: full, usage: nearCap })).toEqual(multiStore);
  });

  it("D-135: the request asks for the documented output limit; thinking counts toward it", async () => {
    const { client, create } = fake({ status: "completed", output_text: JSON.stringify(multiStore) });
    await new GeminiExtractor({ apiKey: FAKE_KEY, client }).extract({ bytes: PNG, mimeType: "image/png" });
    expect(create.mock.calls[0][0]).toMatchObject({ generation_config: { max_output_tokens: GEMINI_MAX_OUTPUT_TOKENS } });
    expect(nearOutputCap({ total_output_tokens: 14_000, total_thought_tokens: 1_200 })).toBe(true); // 15,200 = 95 %
    expect(nearOutputCap({ total_output_tokens: 14_000, total_thought_tokens: 1_000 })).toBe(false);
    expect(nearOutputCap(undefined)).toBe(false);
  });

  it("gives up after the time limit instead of leaving the document stuck", async () => {
    const client: GeminiClient = { interactions: { create: () => new Promise(() => {}) } }; // never answers
    const started = Date.now();
    const error = await new GeminiExtractor({ apiKey: FAKE_KEY, client, timeoutMs: 30 }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error.message).toMatch(/did not answer within/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("the default time limit stays below the 5-minute stuck-reading limit", async () => {
    const { GEMINI_TIMEOUT_MS } = await import("./gemini");
    const { EXTRACTION_STALE_MS } = await import("@/domain/batch");
    expect(GEMINI_TIMEOUT_MS).toBeLessThan(EXTRACTION_STALE_MS);
  });
});
