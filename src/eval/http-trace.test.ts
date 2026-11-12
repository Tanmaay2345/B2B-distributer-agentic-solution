import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiExtractor } from "@/server/extractors/gemini";
import { formatAttempts, traceFetch } from "./http-trace";

/** Evaluation-only HTTP timing (offline: every fetch here is a fake; nothing leaves the machine). */

const FAKE_KEY = "fake-test-key-0000";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

afterEach(() => vi.unstubAllGlobals());

describe("traceFetch", () => {
  it("records status, time to headers, completion and size, without the query string; the response is untouched", async () => {
    let clock = 0;
    const base = vi.fn(async () => {
      clock = 1500; // headers after 1.5 s
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const t = traceFetch(base as unknown as typeof fetch, () => clock);
    const res = await t.fetch(`https://example.test/v1beta/interactions?key=${FAKE_KEY}`, { method: "post" });
    expect(await res.json()).toEqual({ ok: true }); // the caller still reads the body
    await vi.waitFor(() => expect(t.attempts[0].completeSeconds).not.toBeNull());
    expect(t.attempts[0]).toMatchObject({ n: 1, method: "POST", target: "example.test/v1beta/interactions", status: 200, headersSeconds: 1.5, bytes: 11, error: null });
    expect(JSON.stringify(t.attempts)).not.toContain(FAKE_KEY);
  });

  it("records failed attempts by error class only, and Retry-After values", async () => {
    const base = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "7" } }))
      .mockRejectedValueOnce(new TypeError(`fetch failed for https://x.test/?key=${FAKE_KEY}`));
    const t = traceFetch(base as unknown as typeof fetch);
    expect((await t.fetch("https://x.test/a")).status).toBe(429);
    await expect(t.fetch("https://x.test/a")).rejects.toThrow();
    expect(t.attempts.map((a) => [a.status, a.retryAfter, a.error])).toEqual([[429, "7", null], [null, null, "TypeError"]]);
    const lines = formatAttempts(t.attempts).join("\n");
    expect(lines).toContain("HTTP attempts: 2 (retried)");
    expect(lines).toContain("retry-after 7");
    expect(lines).toContain("no response (TypeError)");
    expect(lines).not.toContain(FAKE_KEY);
  });

  it("records every request the adapter sends; the SDK adds no hidden retries (real SDK, fake network)", async () => {
    const seen: string[] = [];
    const fakeNetwork = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seen.push(`${req.method} ${new URL(req.url).host}`);
      return seen.length < 4 ? new Response(JSON.stringify({ error: { code: 503, message: "busy" } }), { status: 503 }) : new Response(JSON.stringify({ error: { code: 400, message: "stop" } }), { status: 400 });
    });
    const t = traceFetch(fakeNetwork as unknown as typeof fetch);
    vi.stubGlobal("fetch", t.fetch);
    const error = await new GeminiExtractor({ apiKey: FAKE_KEY, timeoutMs: 60_000, sleep: async () => {} }).extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e);
    expect(error).toBeInstanceOf(Error); // the fake never answers successfully
    expect(t.attempts.map((a) => a.status)).toEqual([503, 503, 503]); // first request + two explicit retries (D-047, D-114), then it stops
    expect(new Set(t.attempts.map((a) => a.target)).size).toBe(1);
    expect(t.attempts[0].target).toMatch(/interactions$/);
    expect(JSON.stringify(t.attempts)).not.toContain(FAKE_KEY);
  }, 30_000);
});
