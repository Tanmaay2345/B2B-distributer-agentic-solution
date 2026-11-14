import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReservationOutcome } from "@/domain/reading-quota";
import { JsonFileRepository, LocalDocumentStorage } from "../adapters/local";
import type { Extractor } from "../ports";
import { BatchService } from "../service";
import { GNANI_TTS_SSE_URL, GnaniTextToSpeech, sseAudio } from "./gnani-tts";

/**
 * D-126 (V3): Gnani's streamed text-to-speech, offline. The answers are SYNTHETIC, in the event format Gnani documents
 * (start, chunk with base64 audio, complete; error with { type, message }); the key is not a credential.
 */
const KEY = "fake-tts-key-0000";
const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const event = (name: string, data: unknown) => `event: ${name}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
const SSE = [event("start", { status: "streaming_started", text: "x" }), event("chunk", { chunk_index: 1, audio: b64([1, 2, 3]), is_final: false }), event("chunk", { chunk_index: 2, audio: b64([4, 5]), is_final: false }), event("complete", { chunk_index: 3, audio: "", is_final: true })].join("");

/** A body that arrives in pieces cut at arbitrary places, events split across them. */
function body(text: string, cuts = [7, 30, 31, 90]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const c of [...cuts.filter((x) => x < bytes.length), bytes.length]) {
    parts.push(bytes.slice(at, c));
    at = c;
  }
  return new ReadableStream({
    pull(controller) {
      const next = parts.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
}
async function all(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out.push(...value);
  }
}

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("the event stream (D-126)", () => {
  it("the audio of every chunk, in order, however the body is cut", async () => {
    expect(await all(sseAudio(body(SSE)))).toEqual([1, 2, 3, 4, 5]);
    expect(await all(sseAudio(body(SSE, [1, 2, 3, 4, 5, 6, 50, 51, 52])))).toEqual([1, 2, 3, 4, 5]);
  });

  it("an error event, unreadable data, or an end without 'complete' fails the stream: part of a reply is never all of it", async () => {
    await expect(all(sseAudio(body(event("chunk", { audio: b64([1]) }) + event("error", { type: "error", message: "Invalid text" }))))).rejects.toMatchObject({ code: "FAILED" });
    await expect(all(sseAudio(body("event: chunk\ndata: {not json\n\n")))).rejects.toMatchObject({ code: "FAILED" });
    await expect(all(sseAudio(body(event("chunk", { audio: b64([1, 2]) }))))).rejects.toThrow(/before it was complete/);
  });
});

describe("the adapter (D-126)", () => {
  it("the streaming endpoint, the key only in its header, MP3, the language's voice; one permission asked first", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => (sent.push({ url, init }), new Response(body(SSE), { status: 200, headers: { "content-type": "text/event-stream" } })));
    const permits: number[] = [];
    const tts = new GnaniTextToSpeech({ apiKey: KEY, fetchFn: fetchFn as unknown as typeof fetch });
    const answer = await tts.synthesizeStream({ text: "Your 2 draft orders are saved.", language: "en", beforeRequest: async () => void permits.push(1) });
    expect(await all(answer.stream)).toEqual([1, 2, 3, 4, 5]);
    expect(answer).toMatchObject({ mimeType: "audio/mpeg", spokenAs: { language: "en-IN", voice: "Kaveri" } });
    expect(sent[0].url).toBe(GNANI_TTS_SSE_URL);
    expect((sent[0].init.headers as Record<string, string>)["X-API-Key-ID"]).toBe(KEY);
    expect(JSON.parse(String(sent[0].init.body))).toMatchObject({ text: "Your 2 draft orders are saved.", model: "timbre-v2.5", voice: "Kaveri", language: "en-IN", audio_config: { container: "mp3" } });
    expect(permits).toEqual([1]);
  });

  it("refusals before the stream: Gnani's one-request-at-a-time limit, credentials; a request the limits refuse is never sent", async () => {
    const reply = (status: number) => vi.fn(async () => new Response(JSON.stringify({ detail: { error_code: "RATE_LIMITED" } }), { status }));
    await expect(new GnaniTextToSpeech({ apiKey: KEY, fetchFn: reply(429) as unknown as typeof fetch }).synthesizeStream({ text: "x" })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(new GnaniTextToSpeech({ apiKey: KEY, fetchFn: reply(403) as unknown as typeof fetch }).synthesizeStream({ text: "x" })).rejects.toMatchObject({ code: "AUTH" });
    const never = vi.fn();
    await expect(new GnaniTextToSpeech({ apiKey: KEY, fetchFn: never as unknown as typeof fetch }).synthesizeStream({ text: "x", beforeRequest: async () => { throw new Error("refused"); } })).rejects.toThrow("refused");
    expect(never).not.toHaveBeenCalled();
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain(KEY);
  });
});

describe("the service (D-126)", () => {
  let dir: string;
  beforeEach(async () => (dir = await mkdtemp(path.join(tmpdir(), "tts-stream-"))));
  afterEach(async () => rm(dir, { recursive: true, force: true }));
  const extractor: Extractor = { provider: "fixture", model: null, demo: true, extract: async () => { throw new Error("unused"); } };
  function service(opts: { streaming: boolean; fetchFn: typeof fetch }) {
    const repo = new JsonFileRepository(path.join(dir, "db.json"));
    const settled: string[] = [];
    const settle = repo.settleVoice.bind(repo) as (id: string, outcome: ReservationOutcome) => Promise<void>;
    repo.settleVoice = async (id: string, outcome: ReservationOutcome) => {
      await settle(id, outcome);
      settled.push(outcome); // recorded once it is written
    };
    const s = new BatchService({ storage: new LocalDocumentStorage(path.join(dir, "docs")), repo, extractor, speechOutput: new GnaniTextToSpeech({ apiKey: KEY, fetchFn: opts.fetchFn }), speechStreaming: opts.streaming });
    return { s: s.forActor({ userId: "anita", orgId: "org-a" }), settled };
  }
  const ok = (() => vi.fn(async () => new Response(body(SSE), { status: 200 }))) as () => typeof fetch;

  it("off unless TTS_STREAMING is on: refused before anything is reserved or sent", async () => {
    const fetchFn = ok();
    const { s, settled } = service({ streaming: false, fetchFn });
    await expect(s.speakStream("Saved.", "en")).rejects.toMatchObject({ code: "FEATURE_DISABLED" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(settled).toEqual([]);
  });

  it("on: the bytes as they come, and the reservation settled as used when the stream ends", async () => {
    const { s, settled } = service({ streaming: true, fetchFn: ok() });
    const answer = await s.speakStream("Saved.", "en");
    expect(settled).toEqual([]); // still streaming
    expect(await all(answer.stream)).toEqual([1, 2, 3, 4, 5]);
    await vi.waitFor(() => expect(settled.at(-1)).toBe("succeeded"));
  });

  it("a stream that breaks settles the reservation as failed", async () => {
    const broken = vi.fn(async () => new Response(body(event("chunk", { audio: b64([9]) })), { status: 200 })) as unknown as typeof fetch;
    const { s, settled } = service({ streaming: true, fetchFn: broken });
    const answer = await s.speakStream("Saved.", "en");
    await expect(all(answer.stream)).rejects.toMatchObject({ code: "FAILED" });
    await vi.waitFor(() => expect(settled.at(-1)).toBe("failed"));
  });
});
