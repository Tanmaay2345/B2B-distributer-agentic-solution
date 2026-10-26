// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeWav, textAsWav } from "@/lib/wav";
import { AgentPanel } from "./agent-panel";
import { startMicRecording, type StartRecording } from "./voice-assistant";
import { WorkspaceCommand } from "./workspace-command";

/**
 * Microphone recording and sending (D-049), offline. The real recorder runs against a fake
 * getUserMedia/AudioContext; the components run with an injected recorder and a fake network.
 * Diagnostics are metadata only: no audio samples ever reach the log.
 */

/** A fake Web Audio + microphone; `feed` delivers sample blocks as the browser would. */
function fakeBrowserAudio(opts: { suspended?: boolean; getUserMedia?: () => Promise<unknown>; permission?: string } = {}) {
  const resume = vi.fn(async function (this: { state: string }) {
    this.state = "running";
  });
  let node: { onaudioprocess: ((e: unknown) => void) | null } | null = null;
  const track = { readyState: "live", muted: false, enabled: true, stop: vi.fn() };
  class FakeAudioContext {
    state = opts.suspended ? "suspended" : "running";
    sampleRate = 48_000;
    resume = resume;
    destination = {};
    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }
    createScriptProcessor() {
      node = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() } as never;
      return node;
    }
    close = vi.fn(async () => undefined);
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: opts.getUserMedia ?? (async () => ({ getAudioTracks: () => [track], getTracks: () => [track] })) },
  });
  Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: async () => ({ state: opts.permission ?? "granted" }) } });
  const feed = (seconds: number, value: (i: number) => number) => {
    for (let done = 0; done < seconds * 48_000; done += 4096) {
      const block = Float32Array.from({ length: Math.min(4096, seconds * 48_000 - done) }, (_, i) => value(done + i));
      node!.onaudioprocess!({ inputBuffer: { getChannelData: () => block } });
    }
  };
  return { feed, resume, track };
}

const tone = (i: number) => 0.2 * Math.sin(i / 10);
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  log = vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  log.mockRestore();
  vi.unstubAllGlobals();
});
const logged = (): [string, unknown][] => log.mock.calls.map((c: unknown[]) => [String(c[0]), c[1]]);
const loggedEvents = () => logged().map(([e]) => e);

describe("browser recorder (startMicRecording)", () => {
  it("records 1 s to a 16 kHz mono WAV, resumes a suspended audio context, and logs metadata only", async () => {
    const audio = fakeBrowserAudio({ suspended: true });
    const rec = await startMicRecording(() => {});
    expect(audio.resume).toHaveBeenCalled();
    audio.feed(1, tone);
    const wav = await rec.stop();
    const info = describeWav(wav)!;
    expect(info).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
    expect(info.seconds).toBeCloseTo(1, 1);
    expect(audio.track.stop).toHaveBeenCalled(); // the microphone is released
    expect(loggedEvents()).toEqual(["[mic] start requested", "[mic] microphone opened", "[mic] audio context suspended: resuming", "[mic] recording started", "[mic] recording stopped"]);
    expect(logged()[0][1]).toEqual({ permission: "granted" });
    expect(logged()[4][1]).toMatchObject({ mimeType: "audio/wav", wavBytes: wav.length, capturedSeconds: 1, notSent: null });
    expect(JSON.stringify(logged()).length).toBeLessThan(2000); // no sample data in the log
  });

  it.each([
    ["no samples at all", 0, tone, /No sound was captured: the microphone delivered no audio/],
    ["a 0.2 s click", 0.2, tone, /The recording was too short \(0\.2 s\)/],
    ["1 s of exact silence", 1, () => 0, /completely silent: the microphone may be muted/],
  ])("refuses %s with a clear reason (nothing to send)", async (_name, seconds, value, message) => {
    const audio = fakeBrowserAudio();
    const rec = await startMicRecording(() => {});
    if (seconds) audio.feed(seconds, value);
    await expect(rec.stop()).rejects.toThrow(message);
    expect(logged().at(-1)).toEqual(["[mic] recording stopped", expect.objectContaining({ wavBytes: 0, notSent: expect.any(String) })]);
  });

  it("a refused microphone gives the specific reason and logs the browser's error name", async () => {
    fakeBrowserAudio({ permission: "denied", getUserMedia: async () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })) });
    await expect(startMicRecording(() => {})).rejects.toThrow(/Microphone access is blocked/);
    expect(logged()).toEqual([["[mic] start requested", { permission: "denied" }], ["[mic] microphone failed to start", { error: "NotAllowedError" }]]);
  });
});

/** Fake network for the components: the replies are scripted per "METHOD url". */
function fakeNetwork(replies: Record<string, (() => Response | Promise<Response>)[]>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body });
    const next = replies[`${method} ${url}`]?.shift();
    if (!next) throw new Error(`unexpected ${method} ${url}`);
    return next();
  });
  return calls;
}
const ok = (data: unknown) => () => new Response(JSON.stringify({ ok: true, data }), { status: 200 });

describe("upload page assistant (WorkspaceCommand): Stop and send", () => {
  const recorderWith = (stop: () => Promise<Uint8Array>) => {
    let autoStop: () => void = () => {};
    const start = vi.fn<StartRecording>(async (onAutoStop) => {
      autoStop = onAutoStop;
      return { stop: vi.fn(stop), cancel: vi.fn() };
    });
    return { start, autoStop: () => autoStop() };
  };

  it("valid audio: POSTs one audio/wav file to /api/voice/transcriptions, then interprets it", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const wav = textAsWav("show documents that need review");
    const calls = fakeNetwork({
      "POST /api/voice/transcriptions": [ok({ transcription: { id: "t1", transcript: "show documents that need review" } })],
      "POST /api/commands": [ok({ status: "navigate", to: "needs_review", transcript: "show documents that need review" })],
    });
    const rec = recorderWith(async () => wav);
    render(<WorkspaceCommand onNavigate={vi.fn()} startRecording={rec.start} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Speak" }));
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    await screen.findByText("Showing the documents that need review.");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/voice/transcriptions", "POST /api/commands"]);
    const file = (calls[0].body as FormData).get("audio") as File;
    expect([file.type, file.size, file.name]).toEqual(["audio/wav", wav.length, "command.wav"]);
    expect(logged()).toEqual([
      ["[mic] upload started", { endpoint: "/api/voice/transcriptions", mimeType: "audio/wav", bytes: wav.length }],
      ["[mic] upload succeeded", { transcriptionId: "t1" }],
    ]);
  });

  it("an empty recording is not sent and the reason is shown", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const calls = fakeNetwork({});
    const rec = recorderWith(async () => Promise.reject(new Error("No sound was captured: the microphone delivered no audio. Check that the right microphone is selected and not muted, then try again, or type the command instead.")));
    render(<WorkspaceCommand onNavigate={vi.fn()} startRecording={rec.start} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Speak" }));
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/No sound was captured.*Nothing was sent\./);
    expect(calls).toEqual([]);
    expect(screen.getByRole("button", { name: "Speak" })).toBeTruthy(); // ready to try again
  });

  it("a microphone that fails to start shows the specific reason (not the generic one)", async () => {
    fakeBrowserAudio({ permission: "denied", getUserMedia: async () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })) });
    fakeNetwork({});
    render(<WorkspaceCommand onNavigate={vi.fn()} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Speak" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Microphone access is blocked\. Allow the microphone for this site/);
  });

  it("an upload that cannot reach the server says the recording was not sent", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const calls = fakeNetwork({ "POST /api/voice/transcriptions": [() => Promise.reject(new TypeError("Failed to fetch"))] });
    const rec = recorderWith(async () => textAsWav("show documents"));
    render(<WorkspaceCommand onNavigate={vi.fn()} startRecording={rec.start} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Speak" }));
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/The recording could not be sent: Cannot reach the server\. Check your connection and retry\. Nothing was changed\./);
    expect(calls.map((c) => c.url)).toEqual(["/api/voice/transcriptions"]); // no command after a failed upload
    expect(logged().at(-1)).toEqual(["[mic] upload failed: not delivered", { code: "NETWORK" }]);
  });

  it("the 25 s auto-stop sends the recording (it used to start a new one)", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const calls = fakeNetwork({
      "POST /api/voice/transcriptions": [ok({ transcription: { id: "t2", transcript: "upload a document" } })],
      "POST /api/commands": [ok({ status: "navigate", to: "upload", transcript: "upload a document" })],
    });
    const rec = recorderWith(async () => textAsWav("upload a document"));
    render(<WorkspaceCommand onNavigate={vi.fn()} startRecording={rec.start} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Speak" }));
    await screen.findByRole("button", { name: "Stop and send" });
    rec.autoStop();
    await waitFor(() => expect(calls.map((c) => c.url)).toEqual(["/api/voice/transcriptions", "/api/commands"]));
    expect(rec.start).toHaveBeenCalledTimes(1);
  });
});

describe("documents page assistant (AgentPanel)", () => {
  it("the auto-stop sends the recording instead of starting a new one", async () => {
    const calls = fakeNetwork({
      "GET /api/agent/tasks": [ok({ tasks: [] })],
      "POST /api/voice/transcriptions": [() => new Response(JSON.stringify({ ok: false, error: { code: "EMPTY_TRANSCRIPT", message: "Recording check (offline test provider, no speech recognition)." } }), { status: 422 })],
    });
    let autoStop: () => void = () => {};
    const start = vi.fn<StartRecording>(async (onAutoStop) => {
      autoStop = onAutoStop;
      return { stop: async () => textAsWav("x"), cancel: vi.fn() };
    });
    render(<AgentPanel startRecording={start} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Speak" }));
    autoStop();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Recording check \(offline test provider/);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/api/voice/transcriptions"]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(logged().at(-1)).toEqual(["[mic] upload delivered, server answered with an error", { code: "EMPTY_TRANSCRIPT" }]);
  });
});

describe("review page assistant (CommandAssistant): development recording link", () => {
  it("after Stop and send, offers exactly the recorded bytes as a WAV download", async () => {
    const { CommandAssistant } = await import("./assistant");
    const wav = textAsWav("change colgate quantity to 30 for raju general store");
    const blobs: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn((b: Blob) => (blobs.push(b), "blob:test-recording")), revokeObjectURL: vi.fn() }));
    const sendVoice = vi.fn(async () => ({ status: "answer", query: "missing_info", message: "Nothing is missing.", items: [], transcript: "x" }) as never);
    const start = vi.fn<StartRecording>(async () => ({ stop: async () => wav, cancel: vi.fn() }));
    render(<CommandAssistant disabled={false} send={vi.fn()} sendVoice={sendVoice} startRecording={start} decide={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Speak" }));
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    const link = await screen.findByRole("link", { name: "download to listen" });
    expect(link.getAttribute("href")).toBe("blob:test-recording");
    expect(link.getAttribute("download")).toBe("command.wav");
    expect(sendVoice).toHaveBeenCalledWith(wav); // the same bytes that were sent
    expect([blobs[0].size, blobs[0].type]).toEqual([wav.length, "audio/wav"]);
  });
});
