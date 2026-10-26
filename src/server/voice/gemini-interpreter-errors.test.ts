import http from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiCommandInterpreter } from "./gemini-interpreter";
import { InterpreterError } from "./ports";

/**
 * Voice-command interpreter: time limit, cancellation, no hidden retries and errors by real cause
 * (D-048). Real SDK and Node's real fetch against a server on 127.0.0.1 — nothing leaves the
 * machine; the key below is not a credential.
 */
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

const FAKE_KEY = "fake-interpreter-key-0000";
const CONTEXT = { retailers: ["Sharma General Store"], products: [{ name: "Fortune Oil 1L", retailer: "Sharma General Store" }] };
const UNDO = { action: "undo", retailer: null, product: null, field: null, new_value: null, to_retailer: null, product_name: null, quantity: null, unit: null, reason: null };
const answer = (flat: unknown) => ({ id: "v1_i", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(flat) }] }] });

type Reply = { status: number; body: unknown; headers?: Record<string, string> };
let reply: Reply;
const seen: { slow: boolean; closedEarly: boolean }[] = [];
let server: http.Server;
let baseUrl: string;
let log: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const entry = { slow: body.includes("SLOW"), closedEarly: false };
      seen.push(entry);
      res.on("close", () => (entry.closedEarly = !res.writableFinished));
      if (entry.slow) return; // never answers: only the client's time limit ends it
      res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

const interpreter = (timeoutMs = 10_000, url = baseUrl) => new GeminiCommandInterpreter({ apiKey: FAKE_KEY, baseUrl: url, timeoutMs });
async function withGc<T>(work: Promise<T>): Promise<T> {
  const t = setInterval(gc, 50);
  try {
    return await work;
  } finally {
    clearInterval(t);
  }
}

describe("Gemini command interpreter: errors by real cause, one request each (SDK retries off)", () => {
  it.each([
    ["401", { status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED", message: "bad key" } } }, /rejected the server's credentials/],
    ["403", { status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "no access" } } }, /rejected the server's credentials/],
    ["429 rate limit", { status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "slow down" } }, headers: { "retry-after": "30" } }, /busy\. Try again in a moment/],
    ["429 zero quota", { status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel", quotaValue: "0" }] }] } } }, /quota for this project is used up/],
    ["500", { status: 500, body: { error: { code: 500, status: "INTERNAL", message: "boom" } } }, /temporarily unavailable \(500\)/],
    ["503", { status: 503, body: { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } } }, /temporarily unavailable \(503\): the model is busy at Google \(high demand\)/],
    ["404", { status: 404, body: { error: { code: 404, status: "NOT_FOUND", message: "no such model" } } }, /model "gemini-3\.8-flash" was not found or is not available \(404\)\. Check GEMINI_MODEL/],
  ])("%s", async (_name, r, message) => {
    reply = r as Reply;
    const error = await interpreter().interpret("change the oil to 3", CONTEXT).catch((e) => e);
    expect(error).toBeInstanceOf(InterpreterError);
    expect(error.message).toMatch(message);
    expect(seen).toHaveLength(1); // the SDK would otherwise retry 408/429/5xx up to 4 times
    expect(JSON.stringify(log.mock.calls) + error.message).not.toContain(FAKE_KEY);
  });

  it("a connection failure is reported as unreachable, not as a bad command", async () => {
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    await new Promise<void>((r) => closed.close(() => r())); // nothing listens there now
    const error = await interpreter(10_000, `http://127.0.0.1:${port}`).interpret("x", CONTEXT).catch((e) => e);
    expect(error.message).toMatch(/Could not reach the command service/);
  });

  it("a valid answer still becomes a structured action", async () => {
    reply = { status: 200, body: answer(UNDO) };
    expect(await interpreter().interpret("undo that", CONTEXT)).toEqual({ kind: "undo" });
    expect(seen).toHaveLength(1);
  });
});

describe("Gemini command interpreter: time limit and cancellation (real fetch, forced GC)", () => {
  it("gives up at its limit with a timeout message and the server sees the request cancelled", async () => {
    const started = Date.now();
    const error = await withGc(interpreter(800).interpret("SLOW command", CONTEXT).catch((e) => e));
    expect(error).toBeInstanceOf(InterpreterError);
    expect(error.message).toMatch(/did not answer within 1 s/);
    expect(Date.now() - started).toBeLessThan(3000);
    await expect.poll(() => seen.map((s) => s.closedEarly), { timeout: 3000 }).toEqual([true]);
  });

  it("concurrent commands keep their own signals: the slow one is cancelled, the other is answered", async () => {
    reply = { status: 200, body: answer(UNDO) };
    const shared = interpreter(800);
    const [slow, fast] = await withGc(Promise.all([shared.interpret("SLOW command", CONTEXT).catch((e) => e), shared.interpret("undo that", CONTEXT)]));
    expect(slow.message).toMatch(/did not answer within/);
    expect(fast).toEqual({ kind: "undo" });
    await expect.poll(() => seen.map((s) => [s.slow, s.closedEarly]).sort(), { timeout: 3000 }).toEqual([[false, false], [true, true]]);
  });
});

describe("Gemini command interpreter: configuration", () => {
  it("refuses a display name instead of an API model id", () => {
    expect(() => new GeminiCommandInterpreter({ apiKey: FAKE_KEY, model: "Gemini 3.8 Flash" })).toThrow(/not a valid Gemini model id/);
    expect(new GeminiCommandInterpreter({ apiKey: FAKE_KEY, model: "gemini-3.8-flash" }).model).toBe("gemini-3.8-flash");
  });
});
