import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textAsWav, wavFromPcm16 } from "@/lib/wav";
import { JsonFileRepository, LocalDocumentStorage } from "./adapters/local";
import { SyntheticExtractor } from "./extractors/synthetic";
import { BatchService } from "./service";
import { MockSpeechToText, RuleBasedInterpreter } from "./voice/offline";

/**
 * POST /api/voice/transcriptions through the real route (D-028): bad uploads are refused with a
 * safe error code before any speech provider is called. Offline: counting mock provider, temp store.
 */
const g = globalThis as unknown as { batchService?: BatchService };
const headers = { "x-dev-user-id": "anita", "x-dev-org-id": "org-a" };
let dir: string;
let speech: MockSpeechToText;

beforeEach(async () => {
  vi.stubEnv("AUTH_MODE", "dev");
  dir = await mkdtemp(path.join(tmpdir(), "voice-route-"));
  speech = new MockSpeechToText({}, { echo: true });
  g.batchService = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new SyntheticExtractor(),
    speech,
    interpreter: new RuleBasedInterpreter(),
  });
});
afterEach(async () => {
  delete g.batchService;
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function post(form: FormData, extraHeaders: Record<string, string> = headers) {
  const route = await import("@/app/api/voice/transcriptions/route");
  const res = await route.POST(new Request("http://localhost/api/voice/transcriptions", { method: "POST", headers: extraHeaders, body: form }));
  const body = await res.json();
  return { status: res.status, code: body.ok ? null : (body.error.code as string), message: body.ok ? null : (body.error.message as string), data: body.data };
}
const formWith = (bytes: Uint8Array | null, type = "audio/wav") => {
  const f = new FormData();
  if (bytes) f.append("audio", new Blob([bytes as BlobPart], { type }), "command.wav");
  return f;
};

describe("POST /api/voice/transcriptions refuses bad uploads before the speech provider", () => {
  it("a valid WAV is transcribed (one provider call)", async () => {
    const r = await post(formWith(textAsWav("show documents that need review")));
    expect(r).toMatchObject({ status: 200, data: { transcription: { transcript: "show documents that need review" } } });
    expect(speech.calls).toBe(1);
  });

  it.each([
    ["no audio field", formWith(null)],
    ["an empty file", formWith(new Uint8Array(0))],
    ["a WAV header with no samples", formWith(wavFromPcm16(new Uint8Array(0)))],
    ["browser WebM", formWith(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]), "audio/webm")],
    ["text pretending to be audio", formWith(new TextEncoder().encode("not audio at all"))],
  ])("%s → a 4xx error code, nothing sent to the provider", async (_name, form) => {
    const r = await post(form);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(r.code).toBeTruthy();
    expect(speech.calls).toBe(0);
  });

  it("a recording over 30 seconds is refused before the provider", async () => {
    const r = await post(formWith(wavFromPcm16(new Uint8Array(16_000 * 2 * 31))));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(speech.calls).toBe(0);
  });

  it("a WAV header with no samples is refused as EMPTY_FILE (regression: it used to reach the provider)", async () => {
    const r = await post(formWith(wavFromPcm16(new Uint8Array(0))));
    expect([r.status, r.code]).toEqual([400, "EMPTY_FILE"]);
    expect(speech.calls).toBe(0);
  });

  it("in Supabase mode without sign-in support configured, the route fails closed: nothing is read or sent", async () => {
    vi.stubEnv("AUTH_MODE", "supabase");
    const r = await post(formWith(textAsWav("x")), {});
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(["UNAUTHENTICATED", "NOT_CONFIGURED"]).toContain(r.code); // signed-out uploads with Supabase configured: postgres-routes.test.ts
    expect(speech.calls).toBe(0);
  });
});
