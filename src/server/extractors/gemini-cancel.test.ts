import http from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GoogleGenAI } from "@google/genai";
import { streamingTimingClient, type StreamingSdk } from "@/eval/gemini-stream";
import { GeminiExtractor, type GeminiClient } from "./gemini";
import { geminiFetch, withRequestSignal } from "./gemini-fetch";

/**
 * Cancellation really reaches the network (D-047). Real SDK, Node's real fetch, a slow server on
 * 127.0.0.1 (nothing leaves the machine), garbage collection forced during the wait — the
 * condition under which the SDK's cloned Request used to lose its signal in a live run.
 */
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
let server: http.Server;
let baseUrl: string;
const closedEarly: boolean[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    if (req.headers.accept?.includes("text/event-stream")) {
      // Streamed answer: headers and a first event at once, then the body stalls.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: interaction.created\ndata: ${JSON.stringify({ event_type: "interaction.created", interaction: { id: "s", status: "in_progress" } })}\n\n`);
      res.on("close", () => closedEarly.push(!res.writableFinished));
      return;
    }
    const reply = setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", status: "completed", steps: [] }));
    }, 5000);
    res.on("close", () => {
      closedEarly.push(!res.writableFinished); // the client hung up before the answer was sent
      clearTimeout(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function withGc<T>(work: Promise<T>): Promise<T> {
  const timer = setInterval(gc, 50);
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
}

describe("Gemini time limit cancels the HTTP request (real fetch, forced GC)", () => {
  it("the adapter gives up at its limit and the server sees the connection closed", async () => {
    closedEarly.length = 0;
    const extractor = new GeminiExtractor({ apiKey: "fake-test-key-0000", baseUrl, timeoutMs: 800 });
    const started = Date.now();
    const error = await withGc(extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e));
    expect(error.message).toMatch(/did not answer within/);
    expect(Date.now() - started).toBeLessThan(3000);
    await expect.poll(() => closedEarly, { timeout: 3000 }).toEqual([true]);
    expect(extractor.lastAttempts).toMatchObject([{ outcome: "timed_out" }]);
  }, 15_000);

  it("a streamed answer that stalls after its headers is cancelled mid-body too (eval --stream path)", async () => {
    closedEarly.length = 0;
    const sdk = new GoogleGenAI({ apiKey: "fake-test-key-0000", httpOptions: { fetch: geminiFetch, baseUrl } }) as unknown as StreamingSdk;
    const probe = streamingTimingClient(sdk);
    const extractor = new GeminiExtractor({ client: probe.client as GeminiClient, timeoutMs: 800 });
    const error = await withGc(extractor.extract({ bytes: PNG, mimeType: "image/png" }).catch((e) => e));
    expect(error.message).toMatch(/did not answer within/);
    expect(probe.timings[0].createdEventSeconds).not.toBeNull(); // the headers and first event did arrive
    await expect.poll(() => closedEarly, { timeout: 3000 }).toEqual([true]);
  }, 15_000);

  it("geminiFetch keeps each concurrent call's own signal (one cancelled, the other answered)", async () => {
    closedEarly.length = 0;
    const call = (signal: AbortSignal) =>
      withRequestSignal(signal, () => geminiFetch(`${baseUrl}/v1beta/interactions`, { method: "POST", body: "{}" }).then((r) => r.status, (e: Error) => e.name));
    const [cancelled, answered] = await withGc(Promise.all([call(AbortSignal.timeout(300)), call(new AbortController().signal)]));
    expect(cancelled).toMatch(/AbortError|TimeoutError/);
    expect(answered).toBe(200);
  }, 15_000);
});
