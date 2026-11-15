// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProgressEvent } from "@/domain/progress-events";
import { LANGUAGE_KEY, NARRATION_KEY, NARRATION_SETTLE_MS, NarrationControl, StreamNotStarted, serviceSpeaker, useAsk, useNarration, type AskDeps, type Speaker } from "./narrator";
import type { StartRecording } from "./voice-assistant";

/** D-125: the voice control — opt-in, remembered, each update once, stoppable, captioned. A fake voice; no audio. */
const at = "2026-11-13T09:00:00.000Z";
const received = { id: "b:r:received", kind: "received", at } as ProgressEvent;
const reading = { id: "b:r:s1:started", kind: "reading_started", at, reader: "primary", retry: false } as ProgressEvent;
const read = { id: "b:r:s1:done", kind: "document_read", at, reader: "primary", sections: 2, lines: 3 } as ProgressEvent;
const saving = { id: "b:r:saving", kind: "saving", at, combined: true } as ProgressEvent;

function fakeSpeaker(available = true) {
  const said: string[] = [];
  let release: (() => void) | null = null;
  const speaker: Speaker & { said: string[]; finish: () => void; stops: number } = {
    available,
    said,
    stops: 0,
    speak: (text) => {
      said.push(text);
      return new Promise<void>((r) => (release = r));
    },
    stop() {
      speaker.stops++;
      release?.();
    },
    finish: () => release?.(),
  };
  return speaker;
}
function Harness({ events, speaker, id = "b", autoStart = false }: { events: ProgressEvent[]; speaker: Speaker; id?: string; autoStart?: boolean }) {
  const narration = useNarration({ documentId: id, events, speaker, autoStart });
  return <NarrationControl narration={narration} />;
}
const settle = async () => act(async () => void vi.advanceTimersByTime(NARRATION_SETTLE_MS + 10));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the voice control (D-125)", () => {
  it("right after an upload (autoStart) it speaks without a click; not remembered as a choice; an earlier 'off' wins (2026-11-15)", async () => {
    const speaker = fakeSpeaker();
    render(<Harness events={[received, reading]} speaker={speaker} autoStart />);
    await settle();
    expect(speaker.said).toHaveLength(1);
    expect(localStorage.getItem(NARRATION_KEY)).toBeNull();
    expect(screen.getByRole("button", { name: "Voice updates: on" })).toBeTruthy();
    cleanup();
    localStorage.setItem(NARRATION_KEY, "off");
    const quiet = fakeSpeaker();
    render(<Harness events={[received, reading]} speaker={quiet} id="b3" autoStart />);
    await settle();
    expect(quiet.said).toEqual([]);
  });

  it("off until turned on; the choice is remembered on this device", async () => {
    const speaker = fakeSpeaker();
    render(<Harness events={[received, reading]} speaker={speaker} />);
    await settle();
    expect(speaker.said).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Turn on voice updates" }));
    expect(localStorage.getItem(NARRATION_KEY)).toBe("on");
    await settle();
    expect(speaker.said).toEqual([expect.stringMatching(/^(Aapka document mil gaya|Document aa gaya hai)/)]); // Hinglish by default
    expect(screen.getByRole("status").textContent).toBe(speaker.said[0]); // the caption is what is said
    cleanup();
    const next = fakeSpeaker();
    render(<Harness events={[received, reading]} speaker={next} id="b2" />);
    await settle();
    expect(next.said).toHaveLength(1); // remembered: no click needed on the next document
  });

  it("each update once: the same events again, a re-render or a reload say nothing new", async () => {
    localStorage.setItem(NARRATION_KEY, "on");
    const speaker = fakeSpeaker();
    const { rerender } = render(<Harness events={[received, reading]} speaker={speaker} />);
    await settle();
    speaker.finish();
    rerender(<Harness events={[received, reading]} speaker={speaker} />);
    await settle();
    rerender(<Harness events={[received, reading, read, saving]} speaker={speaker} />);
    await settle();
    expect(speaker.said).toHaveLength(2);
    expect(speaker.said[1]).toMatch(/^2 dukaan aur 3 lines mili hain\. Ab dukaan aur products aapke records se mila ke draft ke roop mein save kar rahe hain\.$/);
    cleanup();
    const again = fakeSpeaker();
    render(<Harness events={[received, reading, read, saving]} speaker={again} />);
    await settle();
    expect(again.said).toEqual([]); // the page reloaded in the same tab: nothing repeated
  });

  it("Stop silences it at once; turning it off stops it too", async () => {
    localStorage.setItem(NARRATION_KEY, "on");
    const speaker = fakeSpeaker();
    render(<Harness events={[received, reading]} speaker={speaker} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(speaker.stops).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Voice updates: on" }));
    expect(localStorage.getItem(NARRATION_KEY)).toBe("off");
    expect(screen.getByRole("button", { name: "Voice updates: off" })).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("follows the language the person last spoke (English, Hindi), Hinglish otherwise", async () => {
    localStorage.setItem(NARRATION_KEY, "on");
    localStorage.setItem(LANGUAGE_KEY, "en");
    const speaker = fakeSpeaker();
    render(<Harness events={[received, reading, read, saving]} speaker={speaker} />);
    await settle();
    expect(speaker.said).toEqual(["I found 2 shops and 3 lines. Now I'm matching the shops and products with your records and saving them as drafts."]);
    expect(screen.getByRole("status").getAttribute("lang")).toBe("en");
  });

  it("without a browser voice, the update is shown as text only", async () => {
    localStorage.setItem(NARRATION_KEY, "on");
    localStorage.setItem(LANGUAGE_KEY, "hi");
    const speaker = fakeSpeaker(false);
    render(<Harness events={[received, reading]} speaker={speaker} />);
    await settle();
    expect(speaker.said).toEqual([]);
    expect(screen.getByRole("status").textContent).toMatch(/^(आपका डॉक्यूमेंट मिल गया|डॉक्यूमेंट आ गया है)/);
    expect(screen.getByText("This browser has no voice: updates are shown here only.")).toBeTruthy();
  });
});

describe("streamed narration (2026-11-15: first sound ~0.7 s instead of ~2.5 s in Production)", () => {
  beforeEach(() => vi.useRealTimers());
  const streamed = () => new Response(new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array([1, 2])), c.close()) }), { status: 200, headers: { "content-type": "audio/mpeg" } });
  const refused = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: "x" } }), { status, headers: { "content-type": "application/json" } });
  const whole = () => new Response(new Blob([new Uint8Array([9])], { type: "audio/mpeg" }), { status: 200 });
  function setup(route: (url: string) => Response, player: (r: Response) => Promise<Blob>) {
    const said: string[] = [];
    const fallback: Speaker & { said: string[] } = { available: true, said, speak: async (text) => void said.push(text), stop: () => {} };
    const urls: string[] = [];
    const fetchFn = vi.fn(async (url: RequestInfo) => (urls.push(String(url)), route(String(url))));
    const played: string[] = [];
    const speaker = serviceSpeaker({ fallback, fetchFn, play: async () => void played.push("whole"), playStream: async (r) => (played.push("stream"), player(r)) });
    return { speaker, fallback, urls, played };
  }

  it("uses the streamed route and plays while it arrives; the same line again comes from memory, not the server", async () => {
    const { speaker, urls, played, fallback } = setup(() => streamed(), async (r) => new Blob([await r.arrayBuffer()]));
    await speaker.speak("Mujhe Shree Ganesh Kirana mila.", "hinglish");
    await speaker.speak("Mujhe Shree Ganesh Kirana mila.", "hinglish");
    expect(urls).toEqual(["/api/voice/speech/stream"]);
    expect(played).toEqual(["stream", "whole"]);
    expect(fallback.said).toEqual([]);
    expect(speaker.served).toBe(2);
  });

  it("streaming not switched on (FEATURE_DISABLED): the whole-file route, and the stream is not asked again", async () => {
    const { speaker, urls, played } = setup((url) => (url.endsWith("/stream") ? refused(404, "FEATURE_DISABLED") : whole()), async () => new Blob());
    await speaker.speak("Line one.", "en");
    await speaker.speak("Line two.", "en");
    expect(urls).toEqual(["/api/voice/speech/stream", "/api/voice/speech", "/api/voice/speech"]);
    expect(played).toEqual(["whole", "whole"]);
  });

  it("the browser will not start the stream: the browser's voice says it (nothing heard twice, no second paid request)", async () => {
    const { speaker, urls, fallback } = setup(() => streamed(), async () => { throw new StreamNotStarted("blocked"); });
    await speaker.speak("Line.", "en");
    expect(urls).toEqual(["/api/voice/speech/stream"]);
    expect(fallback.said).toEqual(["Line."]);
  });

  it("a browser without a stream player keeps the whole-file route", async () => {
    const urls: string[] = [];
    const speaker = serviceSpeaker({ fallback: { available: false, speak: async () => {}, stop: () => {} }, fetchFn: async (u) => (urls.push(String(u)), whole()), play: async () => {}, playStream: null });
    await speaker.speak("Line.", "en");
    expect(urls).toEqual(["/api/voice/speech"]);
  });
});

describe("the assistant's own voice, with the browser's as fallback (D-126)", () => {
  beforeEach(() => vi.useRealTimers());
  const audio = () => new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mpeg" }), { status: 200 });
  const refused = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: "x" } }), { status, headers: { "content-type": "application/json" } });
  function setup(answers: (() => Response | Promise<Response>)[]) {
    // A browser voice that finishes each line at once.
    const said: string[] = [];
    const fallback: Speaker & { said: string[] } = { available: true, said, speak: async (text) => void said.push(text), stop: () => {} };
    const sent: { url: string; body: unknown }[] = [];
    const fetchFn = vi.fn(async (url: RequestInfo, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return answers[Math.min(sent.length, answers.length) - 1]();
    });
    const played: number[] = [];
    let playResult: () => Promise<void> = async () => {};
    const speaker = serviceSpeaker({ fallback, fetchFn, play: async () => (played.push(1), playResult()) });
    return { speaker, fallback, sent, played, failPlay: () => (playResult = async () => { throw new Error("blocked"); }) };
  }

  it("Gnani speaks it through the app's speech route, in the narration's language; the browser's voice is not used", async () => {
    const { speaker, fallback, sent, played } = setup([audio]);
    await speaker.speak("Aapke 2 draft orders save ho gaye hain.", "hinglish");
    expect(sent).toEqual([{ url: "/api/voice/speech", body: { text: "Aapke 2 draft orders save ho gaye hain.", language: "hinglish" } }]);
    expect(played).toEqual([1]);
    expect(fallback.said).toEqual([]);
    expect(speaker.served).toBe(1);
  });

  it("the same words again in this session are played from memory, not requested (and paid for) again", async () => {
    const { speaker, sent, played } = setup([audio]);
    await speaker.speak("Ek moment dijiye.", "hinglish");
    await speaker.speak("Ek moment dijiye.", "hinglish");
    await speaker.speak("Ek moment dijiye.", "en");
    expect(sent).toHaveLength(2); // a different language is different audio
    expect(played).toHaveLength(3);
  });

  it("spoken replies off on this installation: the browser's voice, and the server is not asked again", async () => {
    const { speaker, fallback, sent } = setup([() => refused(403, "FEATURE_DISABLED")]);
    await speaker.speak("One.", "en");
    await speaker.speak("Two.", "en");
    expect(sent).toHaveLength(1);
    expect(fallback.said).toEqual(["One.", "Two."]);
  });

  it("busy (Gnani takes one request at a time) or failed: that line in the browser's voice, the next one asks again", async () => {
    const { speaker, fallback, sent, played } = setup([() => refused(429, "RATE_LIMITED"), () => { throw new TypeError("offline"); }, audio]);
    await speaker.speak("One.", "en");
    await speaker.speak("Two.", "en");
    await speaker.speak("Three.", "en");
    expect(sent).toHaveLength(3);
    expect(fallback.said).toEqual(["One.", "Two."]);
    expect(played).toEqual([1]);
  });

  it("audio the browser will not play (no permission to play sound yet): the browser's voice says it instead", async () => {
    const { speaker, fallback, failPlay } = setup([audio]);
    failPlay();
    await speaker.speak("One.", "en");
    expect(fallback.said).toEqual(["One."]);
    expect(speaker.fellBack).toBe(1);
  });

  it("Stop while the audio is being fetched: nothing is said", async () => {
    let answer!: (r: Response) => void;
    const { speaker, fallback, played } = setup([() => new Promise<Response>((r) => (answer = r))]);
    const said = speaker.speak("One.", "en");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    speaker.stop();
    answer(audio());
    await said;
    expect(played).toEqual([]);
    expect(fallback.said).toEqual([]);
  });
});

describe("asking while it is processed (D-127)", () => {
  /** A microphone that hears speech, then ends the recording; or one that hears nothing. */
  const mic = (speech = true): StartRecording => async (onAutoStop, onLevel) => {
    queueMicrotask(() => {
      for (let t = 0; t <= 1200; t += 85) onLevel?.(speech && t > 350 ? 0.6 : 0.005, t);
      onAutoStop();
    });
    return { stop: async () => new Uint8Array([1, 2]), cancel: () => {} };
  };
  function Ask({ events, speaker, deps }: { events: ProgressEvent[]; speaker: Speaker; deps: AskDeps }) {
    const narration = useNarration({ documentId: "q", events, speaker });
    const asking = useAsk(narration, deps);
    return <NarrationControl narration={narration} asking={asking} />;
  }

  it("Ask stops what is being said, holds the narration, says and shows the answer, then the narration goes on, combined", async () => {
    localStorage.setItem(NARRATION_KEY, "on");
    const speaker = fakeSpeaker();
    const asked: string[] = [];
    const deps: AskDeps = { startRecording: mic(), transcribe: async () => ({ transcript: "How many shops have you identified?", language: "en" }), ask: async (text) => (asked.push(text), { text: "I've found 2 retailer sections.", lang: "en" }) };
    const { rerender } = render(<Ask events={[received, reading]} speaker={speaker} deps={deps} />);
    await settle();
    expect(speaker.said).toHaveLength(1); // the start, being said
    fireEvent.click(screen.getByRole("button", { name: "Ask a question" }));
    expect(speaker.stops).toBeGreaterThanOrEqual(1); // narration stopped at once
    // Meanwhile the document moves on: nothing is narrated while the question is open.
    rerender(<Ask events={[received, reading, read, saving]} speaker={speaker} deps={deps} />);
    await settle();
    await vi.waitFor(() => expect(speaker.said.at(-1)).toBe("I've found 2 retailer sections."));
    expect(asked).toEqual(["How many shops have you identified?"]);
    expect(screen.getByRole("status").textContent).toBe("I've found 2 retailer sections.");
    expect(screen.getByText("You asked: “How many shops have you identified?”")).toBeTruthy();
    expect(speaker.said).toHaveLength(2); // the progress that happened meanwhile was not said over the answer
    speaker.finish(); // the answer ends
    await act(async () => {});
    await settle();
    expect(speaker.said).toHaveLength(3);
    expect(speaker.said[2]).toMatch(/^I found 2 shops and 3 lines\./); // the narration goes on with one combined update
    expect(localStorage.getItem(LANGUAGE_KEY)).toBe("en"); // and from now on in the language the person spoke
  });

  it("nothing heard: said so, nothing asked, the narration goes on", async () => {
    localStorage.setItem(NARRATION_KEY, "on");
    const speaker = fakeSpeaker();
    const ask = vi.fn();
    render(<Ask events={[received, reading]} speaker={speaker} deps={{ startRecording: mic(false), transcribe: vi.fn(), ask }} />);
    fireEvent.click(screen.getByRole("button", { name: "Ask a question" }));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toBe("I didn't hear a question. Press Ask and try again."));
    expect(ask).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Ask a question" })).toBeTruthy();
  });

  it("the answer is shown even with voice updates off, because it was asked for", async () => {
    localStorage.setItem(NARRATION_KEY, "off");
    const speaker = fakeSpeaker();
    render(<Ask events={[received, reading]} speaker={speaker} deps={{ startRecording: mic(), transcribe: async () => ({ transcript: "is it saved" }), ask: async () => ({ text: "Not yet — the slip is still being read.", lang: "en" }) }} />);
    await settle();
    expect(speaker.said).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Ask a question" }));
    await vi.waitFor(() => expect(screen.getByRole("status").textContent).toBe("Not yet — the slip is still being read."));
  });
});
