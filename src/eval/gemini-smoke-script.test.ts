import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * scripts/gemini-smoke.ts — the live diagnostic command, verified offline: the real script runs against a server on
 * 127.0.0.1 with a fake key and an explicit model (it never loads .env.local, nothing leaves the machine).
 */
const FAKE_KEY = "fake-smoke-key-0000";
const ROOT = path.resolve(__dirname, "../..");
type Reply = { status: number; body: unknown; delayMs?: number; headers?: Record<string, string> };
let reply: Reply;
const requests: { closedEarly: boolean; method: string; url: string; keyInHeader: boolean }[] = [];
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    const entry = { closedEarly: false, method: req.method ?? "", url: req.url ?? "", keyInHeader: req.headers["x-goog-api-key"] === FAKE_KEY };
    requests.push(entry);
    const t = setTimeout(() => {
      res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      res.end(JSON.stringify(reply.body));
    }, reply.delayMs ?? 0);
    res.on("close", () => {
      entry.closedEarly = !res.writableFinished;
      clearTimeout(t);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function smoke(args: string[], model = "gemini-3.8-flash"): Promise<{ code: number; out: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--conditions=react-server", "--import", "tsx", "scripts/gemini-smoke.ts", ...args],
      { cwd: ROOT, env: { ...process.env, GEMINI_API_KEY: FAKE_KEY, GEMINI_MODEL: model }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr, ms: Date.now() - started }),
    );
  });
}
const ok = { id: "v1_x", status: "completed", service_tier: "standard", steps: [{ type: "model_output", content: [{ type: "text", text: '{"reply":"OK"}' }] }], usage: { total_input_tokens: 17, total_output_tokens: 6, total_thought_tokens: 0 } };

describe("gemini-smoke.ts (offline, local server)", () => {
  it("refuses without --allow-paid, with an invalid model setting, or with a non-local --base-url", async () => {
    expect((await smoke([])).code).toBe(2);
    const bad = await smoke(["--allow-paid", "--base-url", baseUrl], "Gemini 3.8 Flash");
    expect(bad.code).toBe(2);
    expect(bad.out).toMatch(/not a valid Gemini model id/);
    expect((await smoke(["--allow-paid", "--base-url", "https://example.com"])).code).toBe(2);
  }, 60_000);

  it("success: exactly one request, timings, status, tokens; exit 0; no key in the output", async () => {
    reply = { status: 200, body: ok };
    requests.length = 0;
    const r = await smoke(["--allow-paid", "--base-url", baseUrl]);
    expect(r.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(r.out).toMatch(/Started: \d{4}-\d\d-\d\dT/);
    expect(r.out).toMatch(/Outcome: answered · interaction status completed · valid JSON, reply="OK"/);
    expect(r.out).toMatch(/HTTP status: 200 · first response \(headers\): \d+\.\d s · total: \d+\.\d s/);
    expect(r.out).toMatch(/Service tier: standard · tokens: input 17 · output 6 · thinking 0/);
    expect(r.out).not.toContain(FAKE_KEY);
  }, 60_000);

  it.each([
    ["429 quota", { status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: `quota (${FAKE_KEY})`, details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel", quotaValue: "20" }] }] } }, headers: { "retry-after": "30" } }, /failed · quota used up \(daily or zero limit\)/],
    ["500", { status: 500, body: { error: { code: 500, status: "INTERNAL", message: "boom" } } }, /failed · Google server error/],
    ["401", { status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED", message: "bad key" } } }, /failed · authentication \/ permission/],
    ["malformed answer", { status: 200, body: { ...ok, steps: [{ type: "model_output", content: [{ type: "text", text: "{nope" }] }] } }, /Outcome: answered · interaction status completed · not valid JSON/],
  ])("%s: one request, no retry, safe category, exit 1", async (_name, r, pattern) => {
    reply = r as Reply;
    requests.length = 0;
    const res = await smoke(["--allow-paid", "--base-url", baseUrl]);
    expect(res.code).toBe(1);
    expect(requests).toHaveLength(1); // SDK retries are off
    expect(res.out).toMatch(pattern);
    expect(res.out).not.toContain(FAKE_KEY);
  }, 60_000);

  it("--lookup: one GET of the model's metadata (no generation), key in the header only; exit 0", async () => {
    reply = { status: 200, body: { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", version: "3.8", inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens"] } };
    requests.length = 0;
    const r = await smoke(["--allow-paid", "--lookup", "--base-url", baseUrl]);
    expect(r.code).toBe(0);
    expect(requests).toEqual([{ closedEarly: false, method: "GET", url: "/v1beta/models/gemini-3.8-flash", keyInHeader: true }]); // no query string, no interactions call
    expect(r.out).toMatch(/Model lookup \(no generation\)/);
    expect(r.out).toMatch(/Outcome: answered · model found/);
    expect(r.out).toMatch(/HTTP status: 200 · first response \(headers\): \d+\.\d s · total: \d+\.\d s/);
    expect(r.out).toMatch(/display name Gemini 3\.8 Flash · version 3\.8 · input limit 1048576 · output limit 65536 · methods generateContent, countTokens/);
    expect(r.out).not.toContain(FAKE_KEY);
  }, 60_000);

  it.each([
    ["404", { status: 404, body: { error: { code: 404, status: "NOT_FOUND", message: "models/gemini-3.8-flash is not found" } } }, /failed · model not found \/ not available to this project/],
    ["403", { status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: `denied ${FAKE_KEY}` } } }, /failed · authentication \/ permission/],
    ["unexpected body", { status: 200, body: { name: "models/other" } }, /answered · unexpected body \(name "models\/other"\)/],
  ])("--lookup %s: safe category, exit 1", async (_name, r, pattern) => {
    reply = r as Reply;
    requests.length = 0;
    const res = await smoke(["--allow-paid", "--lookup", "--base-url", baseUrl]);
    expect(res.code).toBe(1);
    expect(requests).toHaveLength(1);
    expect(res.out).toMatch(pattern);
    expect(res.out).not.toContain(FAKE_KEY);
  }, 60_000);

  it("--lookup time limit: cancelled at the limit, the server sees the connection closed", async () => {
    reply = { status: 200, body: {}, delayMs: 30_000 };
    requests.length = 0;
    const r = await smoke(["--allow-paid", "--lookup", "--base-url", baseUrl, "--timeout", "10"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/failed · time limit reached \(10 s\): request cancelled/);
    expect(r.ms).toBeLessThan(20_000);
    await expect.poll(() => requests.map((q) => q.closedEarly), { timeout: 3000 }).toEqual([true]);
  }, 60_000);

  it("--generate-content: one POST to :generateContent, reply, tokens; key in the header only; exit 0", async () => {
    reply = { status: 200, body: { candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "OK" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, thoughtsTokenCount: 12, totalTokenCount: 17 }, modelVersion: "gemini-3.8-flash" } };
    requests.length = 0;
    const r = await smoke(["--allow-paid", "--generate-content", "--base-url", baseUrl, "--timeout", "30"]);
    expect(r.code).toBe(0);
    expect(requests).toEqual([{ closedEarly: false, method: "POST", url: "/v1beta/models/gemini-3.8-flash:generateContent", keyInHeader: true }]);
    expect(r.out).toMatch(/Outcome: answered · reply "OK" · finish STOP/); // thought parts are not shown
    expect(r.out).toMatch(/HTTP status: 200 · first response \(headers\): \d+\.\d s · total: \d+\.\d s/);
    expect(r.out).toMatch(/tokens: input 4 · output 1 · thinking 12 · total 17/);
    expect(r.out).not.toContain(FAKE_KEY);
  }, 60_000);

  it.each([
    ["429", { status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "busy" } }, headers: { "retry-after": "30" } }, /failed · rate limit \/ quota/],
    ["empty answer", { status: 200, body: { candidates: [{ finishReason: "SAFETY" }] } }, /answered · no text \(finish SAFETY\)/],
  ])("--generate-content %s: one request, exit 1", async (_name, r, pattern) => {
    reply = r as Reply;
    requests.length = 0;
    const res = await smoke(["--allow-paid", "--generate-content", "--base-url", baseUrl]);
    expect(res.code).toBe(1);
    expect(requests).toHaveLength(1);
    expect(res.out).toMatch(pattern);
  }, 60_000);

  it("--generate-content time limit: cancelled, the server sees the connection closed", async () => {
    reply = { status: 200, body: {}, delayMs: 30_000 };
    requests.length = 0;
    const r = await smoke(["--allow-paid", "--generate-content", "--base-url", baseUrl, "--timeout", "10"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/failed · time limit reached \(10 s\): request cancelled/);
    await expect.poll(() => requests.map((q) => q.closedEarly), { timeout: 3000 }).toEqual([true]);
  }, 60_000);

  it("time limit: the request is cancelled (the server sees the connection closed) and the script exits at the limit", async () => {
    reply = { status: 200, body: ok, delayMs: 30_000 };
    requests.length = 0;
    const r = await smoke(["--allow-paid", "--base-url", baseUrl, "--timeout", "10"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/failed · time limit reached \(10 s\): request cancelled/);
    expect(r.out).toMatch(/HTTP status: none/);
    expect(r.ms).toBeLessThan(20_000);
    await expect.poll(() => requests.map((q) => q.closedEarly), { timeout: 3000 }).toEqual([true]);
  }, 60_000);
});
