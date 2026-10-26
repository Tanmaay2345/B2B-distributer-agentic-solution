import http from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { textAsWav } from "@/lib/wav";
import { GnaniSpeechToText } from "./gnani";
import { SpeechError } from "./ports";

/**
 * Gnani adapter time limit with Node's real fetch against a slow server on 127.0.0.1 (nothing
 * leaves the machine; the key is fake): one request, no retry, cancelled at the limit even when
 * garbage collection runs during the wait.
 */
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const FAKE_KEY = "fake-gnani-key-0000";
const seen: { closedEarly: boolean; keyHeader: boolean }[] = [];
let server: http.Server;
let local: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    const entry = { closedEarly: false, keyHeader: req.headers["x-api-key-id"] === FAKE_KEY };
    seen.push(entry);
    res.on("close", () => (entry.closedEarly = !res.writableFinished)); // never answers
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  local = `http://127.0.0.1:${(server.address() as { port: number }).port}/stt/v3`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("Gnani time limit (real fetch, local slow server)", () => {
  it("gives up with TIMEOUT after one request and the server sees the connection closed", async () => {
    const stt = new GnaniSpeechToText({ apiKey: FAKE_KEY, timeoutMs: 800, fetchFn: (_url, init) => fetch(local, init) });
    const gcTimer = setInterval(gc, 50);
    const started = Date.now();
    const error = await stt.transcribe({ audio: textAsWav("x"), mimeType: "audio/wav", language: "en-IN", requestId: "timeout-test" }).catch((e) => e).finally(() => clearInterval(gcTimer));
    expect(error).toBeInstanceOf(SpeechError);
    expect(error.code).toBe("TIMEOUT");
    expect(error.message).toMatch(/did not answer within 1 seconds/);
    expect(error.message).not.toContain(FAKE_KEY);
    expect(Date.now() - started).toBeLessThan(3000);
    await expect.poll(() => seen, { timeout: 3000 }).toEqual([{ closedEarly: true, keyHeader: true }]); // exactly one request, cancelled
  });
});
