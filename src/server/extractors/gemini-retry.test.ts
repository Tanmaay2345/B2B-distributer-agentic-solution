import { GoogleGenAI } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { traceFetch } from "@/eval/http-trace";
import { causeCodes, describeGeminiError, isHardQuota, retryAfterSeconds } from "./gemini-errors";
import { GEMINI_MAX_ATTEMPTS, GeminiExtractor, failureCategory, type GeminiClient } from "./gemini";

/**
 * Explicit, bounded retries, safe error details and cancellation (D-047). Offline: the real SDK
 * runs against a fake `fetch`; nothing leaves the machine and the key below is not a credential.
 */
const FAKE_KEY = "fake-test-key-0000";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const ANSWER = JSON.stringify({ is_sales_document: true, retailer_groups: [], unassigned_rows: [], document_notes: [] });
const OK_BODY = { id: "v1_ok", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: ANSWER }] }], usage: { total_input_tokens: 10, total_output_tokens: 5, total_thought_tokens: 3, total_tokens: 18 } };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const quota429 = (value = "15", id = "GenerateRequestsPerMinutePerProjectPerModel") =>
  json(
    {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: `Quota exceeded for metric generate_requests, limit ${value} (key ${FAKE_KEY})`,
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_requests", quotaId: id, quotaDimensions: { model: "gemini-3.8-flash", location: "global" }, quotaValue: value }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
        ],
      },
    },
    429,
  );

/** The real SDK client over a scripted fake network. */
function realSdk(replies: ((req: Request) => Response | Promise<Response>)[]) {
  const seen: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    seen.push(req);
    const next = replies.shift();
    if (!next) throw new Error("unexpected extra request");
    return next(req);
  });
  return { client: new GoogleGenAI({ apiKey: FAKE_KEY }) as unknown as GeminiClient, seen };
}

let log: ReturnType<typeof vi.spyOn>;
afterEach(() => {
  vi.unstubAllGlobals();
  log?.mockRestore();
});
const quiet = () => (log = vi.spyOn(console, "error").mockImplementation(() => {}));

describe("Gemini 429 handling with the real SDK", () => {
  it("reports a 429 as a rate limit (not a network failure), with Google's reason, and sends exactly the allowed number of requests", async () => {
    quiet();
    const { client, seen } = realSdk([() => quota429(), () => quota429(), () => quota429()]);
    const sleep = vi.fn(async (_ms: number) => {});
    const extractor = new GeminiExtractor({ client, sleep, apiKey: FAKE_KEY });
    const error = await extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/rate limit or quota reached \(Google asked to wait 12 s\)/);
    expect(seen).toHaveLength(GEMINI_MAX_ATTEMPTS); // the SDK's own hidden retries are off
    expect(sleep).toHaveBeenCalledTimes(GEMINI_MAX_ATTEMPTS - 1);
    expect(sleep.mock.calls.every(([ms]) => ms === 12_000)).toBe(true); // Google's RetryInfo, respected exactly
    const [first, last] = extractor.lastAttempts;
    expect(first.error).toMatchObject({ httpStatus: 429, status: "RESOURCE_EXHAUSTED", retryDelaySeconds: 12, quota: [{ id: "GenerateRequestsPerMinutePerProjectPerModel", value: "15", dimensions: { model: "gemini-3.8-flash", location: "global" } }] });
    expect(first.waitSeconds).toBe(12);
    expect(extractor.lastAttempts.at(-1)).toBe(extractor.lastAttempts[GEMINI_MAX_ATTEMPTS - 1]);
    expect(last).toBeDefined();
    expect(extractor.lastAttempts.at(-1)!.stopReason).toMatch(/attempt limit reached \(3\)/);
    expect(JSON.stringify(extractor.lastAttempts) + JSON.stringify(log.mock.calls)).not.toContain(FAKE_KEY); // provider text is redacted
  });

  it("succeeds on the retry after a transient 429, honouring Retry-After over RetryInfo", async () => {
    const { client, seen } = realSdk([() => json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "busy" } }, 429, { "retry-after": "7" }), () => json(OK_BODY)]);
    const sleep = vi.fn(async (_ms: number) => {});
    const extractor = new GeminiExtractor({ client, sleep });
    const out = await extractor.extract({ bytes: PNG, mimeType: "image/png" });
    expect(out.is_sales_document).toBe(true);
    expect(seen).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(7_000);
    expect(extractor.lastAttempts.map((a) => a.outcome)).toEqual(["error", "answered"]);
    expect(extractor.lastUsage).toMatchObject({ inputTokens: 10, outputTokens: 5, thoughtTokens: 3 });
  });

  it.each([
    ["a zero limit on this project", quota429("0")],
    ["a daily quota", quota429("1500", "GenerateRequestsPerDayPerProjectPerModel")],
  ])("does not retry %s and says so", async (_name, reply) => {
    quiet();
    const { client, seen } = realSdk([() => reply]);
    const extractor = new GeminiExtractor({ client, sleep: async () => {} });
    const error = await extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/quota for this project is used up/);
    expect(seen).toHaveLength(1);
    expect(extractor.lastAttempts[0].stopReason).toMatch(/daily or zero quota/);
  });

  it("does not retry when Google asks for a longer wait than allowed, or when too little time would be left", async () => {
    quiet();
    const long = realSdk([() => json({ error: { code: 429, message: "slow down" } }, 429, { "retry-after": "90" })]);
    const a = new GeminiExtractor({ client: long.client, sleep: async () => {} });
    await expect(a.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/asked to wait 90 s/);
    expect(long.seen).toHaveLength(1);
    expect(a.lastAttempts[0].stopReason).toMatch(/longer than allowed/);

    const short = realSdk([() => json({ error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } }, 503, { "retry-after": "10" })]);
    const b = new GeminiExtractor({ client: short.client, sleep: async () => {}, timeoutMs: 20_000 });
    await expect(b.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/temporarily unavailable \(503\)/);
    expect(short.seen).toHaveLength(1);
    expect(b.lastAttempts[0].stopReason).toMatch(/not enough time left/);
  });

  it.each([400, 401, 403])("never retries HTTP %i", async (status) => {
    quiet();
    const { client, seen } = realSdk([() => json({ error: { code: status, message: "no" } }, status)]);
    const extractor = new GeminiExtractor({ client, sleep: async () => {} });
    await expect(extractor.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(extractor.lastAttempts[0].stopReason).toBe("not a transient error");
  });

  it("without provider guidance, waits with exponential backoff and jitter", async () => {
    quiet();
    const { client } = realSdk([() => json({ error: { code: 500, message: "x" } }, 500), () => json({ error: { code: 500, message: "x" } }, 500), () => json({ error: { code: 500, message: "x" } }, 500)]);
    const sleep = vi.fn(async (_ms: number) => {});
    await new GeminiExtractor({ client, sleep, random: () => 1, maxAttempts: 3 }).extract({ bytes: PNG, mimeType: "image/png" }).catch(() => undefined);
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([1250, 2500]); // 1 s × 2^n × (0.75 + jitter)
  });

  it("an unparsable answer after a 200 is rejected, not retried", async () => {
    const { client, seen } = realSdk([() => json({ ...OK_BODY, steps: [{ type: "model_output", content: [{ type: "text", text: "{not json" }] }] })]);
    await expect(new GeminiExtractor({ client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/not valid JSON/);
    expect(seen).toHaveLength(1);
  });
});

describe("actionable messages by cause (real SDK)", () => {
  it("503 high demand: retried twice with a longer busy backoff (4 s, 8 s ± 25 %), then says Google is busy, nothing was read (D-114)", async () => {
    quiet();
    const busy = () => json({ error: { code: 503, status: "UNAVAILABLE", message: "This model is currently experiencing high demand." } }, 503);
    const { client, seen } = realSdk([busy, busy, busy]);
    const sleep = vi.fn(async (_ms: number) => {});
    const extractor = new GeminiExtractor({ client, sleep, random: () => 0.5 });
    const error = await extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toBe("Gemini is temporarily unavailable (503): the model is busy at Google (high demand). Nothing was read. Retry in a few minutes, or enter the order manually.");
    expect(seen).toHaveLength(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([4000, 8000]);
    expect(extractor.lastAttempts[2].stopReason).toMatch(/attempt limit reached \(3\)/);
  });

  it("503 jitter stays within ±25 % of the busy backoff", async () => {
    quiet();
    const busy = () => json({ error: { code: 503, status: "UNAVAILABLE", message: "busy" } }, 503);
    for (const r of [0, 0.999]) {
      const { client } = realSdk([busy, busy, busy]);
      const sleep = vi.fn(async (_ms: number) => {});
      await new GeminiExtractor({ client, sleep, random: () => r }).extract({ bytes: PNG, mimeType: "image/png" }).catch(() => undefined);
      const [a, b] = sleep.mock.calls.map(([ms]) => ms as number);
      expect(a).toBeGreaterThanOrEqual(3000);
      expect(a).toBeLessThanOrEqual(5000);
      expect(b).toBeGreaterThanOrEqual(6000);
      expect(b).toBeLessThanOrEqual(10000);
    }
  });

  it("503 then an answer: the third request is not sent, and the reading succeeds", async () => {
    const busy = () => json({ error: { code: 503, status: "UNAVAILABLE", message: "busy" } }, 503);
    const { client, seen } = realSdk([busy, () => json(OK_BODY)]);
    const out = await new GeminiExtractor({ client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" });
    expect(out.is_sales_document).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it("404 (model not available): not retried, names the model and says retrying will not help", async () => {
    quiet();
    const { client, seen } = realSdk([() => json({ error: { code: 404, status: "NOT_FOUND", message: "models/gemini-3.8-flash is not found" } }, 404)]);
    const error = await new GeminiExtractor({ client, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/model "gemini-3\.8-flash" was not found or is not available to this project \(404\)\. Check GEMINI_MODEL; retrying will not help/);
    expect(seen).toHaveLength(1);
  });

  it("401: not retried, tells the user to enter manually and involve an administrator", async () => {
    quiet();
    const { client, seen } = realSdk([() => json({ error: { code: 401, status: "UNAUTHENTICATED", message: `bad ${FAKE_KEY}` } }, 401)]);
    const error = await new GeminiExtractor({ client, apiKey: FAKE_KEY, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/rejected the server's credentials.*Retrying will not help; enter the order manually and ask an administrator/);
    expect(error.message).not.toContain(FAKE_KEY);
    expect(seen).toHaveLength(1);
  });

  it("a time limit says the service may be busy and nothing was read", async () => {
    const client: GeminiClient = { interactions: { create: () => new Promise(() => {}) } };
    const error = await new GeminiExtractor({ client, timeoutMs: 30 }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/did not answer within 0 s \(the service may be busy\)\. Nothing was read\. Retry in a few minutes, or enter the order manually\./);
  });
});

describe("Gemini time limit cancels the request", () => {
  it("aborts the in-flight HTTP request when the limit is reached (real SDK)", async () => {
    let aborted = false;
    const { client } = realSdk([
      (req) =>
        new Promise<Response>((_, reject) => {
          const stop = () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (req.signal.aborted) stop(); // under load the limit can pass before the SDK reaches fetch
          else req.signal.addEventListener("abort", stop);
        }),
    ]);
    const extractor = new GeminiExtractor({ client, timeoutMs: 300 });
    const started = Date.now();
    await expect(extractor.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/did not answer within 0 s/); // 300 ms rounds to 0 s
    expect(Date.now() - started).toBeLessThan(2000);
    await vi.waitFor(() => expect(aborted).toBe(true));
    expect(extractor.lastAttempts).toMatchObject([{ outcome: "timed_out", stopReason: "time limit reached; request cancelled" }]);
  });

  it("stops waiting to retry when the limit is reached, and a client that ignores the signal still cannot hang the document", async () => {
    quiet();
    const signals: AbortSignal[] = [];
    const client: GeminiClient = {
      interactions: {
        create: async (_p, options) => {
          signals.push(options!.signal);
          throw Object.assign(new Error("429 busy"), { status: 429, error: { error: { code: 429, message: "busy" } }, headers: new Headers({ "retry-after": "1" }) });
        },
      },
    };
    const extractor = new GeminiExtractor({ client, timeoutMs: 16_100, sleep: () => new Promise(() => {}), now: Date.now });
    // 1 s wait + 15 s minimum fits in 16.1 s, so a retry is planned; the (never-ending) wait is cut by the limit.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(16_200);
    vi.useRealTimers();
    // Google had answered 429, so the limit is reported as a rate limit, not as silence.
    expect((await pending).message).toMatch(/answered HTTP 429 \(rate limit\) and then did not finish within 16 s/);
    expect(extractor.lastAttempts[0].stopReason).toBe("time limit reached while waiting to retry");
    expect(signals[0].aborted).toBe(true);
  });
});

describe("connection failures keep their cause code, never their message", () => {
  it("records undici's connect-timeout code through the real SDK, in the adapter attempts and the HTTP trace", async () => {
    quiet();
    const connectTimeout = () => new TypeError("fetch failed", { cause: Object.assign(new Error(`Connect Timeout Error (attempted address: generativelanguage.googleapis.com:443, key=${FAKE_KEY})`), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    const trace = traceFetch((async () => {
      throw connectTimeout();
    }) as unknown as typeof fetch);
    vi.stubGlobal("fetch", trace.fetch);
    const extractor = new GeminiExtractor({ apiKey: FAKE_KEY, sleep: async () => {} });
    await expect(extractor.extract({ bytes: PNG, mimeType: "image/png" })).rejects.toThrow(/Could not reach Gemini/);
    expect(extractor.lastAttempts).toHaveLength(3);
    expect(extractor.lastAttempts[0].error).toMatchObject({ kind: "network", causeCodes: ["UND_ERR_CONNECT_TIMEOUT"] });
    expect(trace.attempts.map((a) => a.causeCodes)).toEqual([["UND_ERR_CONNECT_TIMEOUT"], ["UND_ERR_CONNECT_TIMEOUT"], ["UND_ERR_CONNECT_TIMEOUT"]]);
    const everything = JSON.stringify(extractor.lastAttempts) + JSON.stringify(trace.attempts) + JSON.stringify(log.mock.calls);
    expect(everything).toContain("UND_ERR_CONNECT_TIMEOUT");
    expect(everything).not.toContain(FAKE_KEY);
    expect(everything).not.toContain("attempted address");
  });

  it("collects codes from nested causes and AggregateError members, ignoring anything that is not a plain code", () => {
    const inner = new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" }), Object.assign(new Error("b"), { code: "ENETUNREACH" })]);
    const e = new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "not a code: secret", cause: inner }) });
    expect(causeCodes(e)).toEqual(["ECONNREFUSED", "ENETUNREACH"]);
    const loop: Record<string, unknown> = { code: "ENOTFOUND" };
    loop.cause = loop;
    expect(causeCodes(loop)).toEqual(["ENOTFOUND"]);
  });
});

describe("safe error details", () => {
  it("reads Retry-After in all three forms", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(retryAfterSeconds(h({ "retry-after-ms": "1500" }))).toBe(1.5);
    expect(retryAfterSeconds(h({ "retry-after": "30" }))).toBe(30);
    expect(retryAfterSeconds(h({ "retry-after": new Date(10_000).toUTCString() }), () => 4_000)).toBe(6);
    expect(retryAfterSeconds(h({}))).toBeNull();
  });

  it("never touches the SDK's request metadata (which carries the auth header)", () => {
    const sdkError = Object.assign(new Error("429"), {
      status: 429,
      headers: new Headers(),
      error: { httpMeta: { request: { headers: { "x-goog-api-key": FAKE_KEY } } }, error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "busy" } },
    });
    const d = describeGeminiError(sdkError);
    expect(d).toMatchObject({ kind: "http", httpStatus: 429, status: "RESOURCE_EXHAUSTED", message: "busy" });
    expect(JSON.stringify(d)).not.toContain(FAKE_KEY);
    expect(isHardQuota(d)).toBe(false);
    expect(describeGeminiError(new TypeError("fetch failed"))).toMatchObject({ kind: "network", errorName: "TypeError" });
  });
});

describe("an overloaded model is named, not reported as silence", () => {
  // Preview 2026-11-02: gemini-3.8-flash answered 503 "high demand" after 19 s, the retry then hung until the limit.
  it("after a 503 the time-limit message says Google is overloaded, and the attempts are logged without the key", async () => {
    quiet();
    let calls = 0;
    const client: GeminiClient = {
      interactions: {
        create: async (_p, options) => {
          calls++;
          if (calls === 1) {
            throw Object.assign(new Error(`503 gemini-3.8-flash is currently experiencing high demand (key ${FAKE_KEY})`), {
              status: 503,
              error: { error: { code: 503, status: "UNAVAILABLE", message: "high demand" } },
              headers: new Headers({ "retry-after": "0" }),
            });
          }
          return new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
        },
      } as GeminiClient["interactions"],
    };
    // 0 s wait + 15 s minimum attempt fits in 16.1 s, so the retry is sent; it then hangs until the limit.
    const extractor = new GeminiExtractor({ client, timeoutMs: 16_100, sleep: async () => {}, now: Date.now });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(16_200);
    vi.useRealTimers();
    const error = await pending;
    expect(error.message).toMatch(/is overloaded at Google: it answered HTTP 503 \("high demand"\) and then did not finish within 16 s\. Nothing was read\./);
    expect(extractor.lastAttempts.map((a) => a.outcome)).toEqual(["error", "timed_out"]);
    const logged = log.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(logged).toMatch(/gemini extraction timed out:.*"httpStatus":503/);
    expect(logged).not.toContain(FAKE_KEY);
  });

  it("a plain hang with no earlier answer keeps the 'did not answer' message", async () => {
    quiet();
    const client: GeminiClient = {
      interactions: { create: async (_p, options) => new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))) } as GeminiClient["interactions"],
    };
    const error = await new GeminiExtractor({ client, timeoutMs: 300 }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error.message).toMatch(/did not answer within 0 s/);
  });
});

describe("a 429 that asks to wait for hours is a used-up quota (D-121)", () => {
  const base = { kind: "http" as const, httpStatus: 429, status: "RESOURCE_EXHAUSTED", message: null, quota: [], retryAfterSeconds: null, retryDelaySeconds: null, errorName: null, causeCodes: [], bodyKind: "google_error" as const };
  it("no quota detail but a Retry-After of about 20 hours (the 2026-11-13 free-tier answer): quota_exhausted, so the fallback is taken at once", () => {
    expect(isHardQuota({ ...base, retryAfterSeconds: 72_000 })).toBe(true);
    expect(isHardQuota({ ...base, retryDelaySeconds: 3_601 })).toBe(true);
    expect(failureCategory({ ...base, retryAfterSeconds: 72_000 })).toBe("quota_exhausted");
  });
  it("a short wait, an hour exactly, or no wait at all stays a rate limit; the rule is for 429s only", () => {
    expect(failureCategory({ ...base, retryAfterSeconds: 30 })).toBe("rate_limited");
    expect(failureCategory({ ...base, retryAfterSeconds: 3_600 })).toBe("rate_limited");
    expect(failureCategory(base)).toBe("rate_limited");
    expect(isHardQuota({ ...base, httpStatus: 503, retryAfterSeconds: 72_000 })).toBe(false);
  });
});
