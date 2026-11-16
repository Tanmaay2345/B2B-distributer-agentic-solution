"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { narrationLang, narrationText, planNarration, type NarrationLang } from "@/domain/narration";
import type { ProgressEvent } from "@/domain/progress-events";
import { Endpointer, type EndpointConfig } from "./endpointer";
import { startMicRecording, type StartRecording } from "./voice-assistant";

/**
 * Spoken progress while a document is processed (D-125, voice agent V2). It only says what the server's progress
 * events say (D-124), each event at most once, as a few combined updates; the same words are shown as a caption.
 *
 *   * Opt-in: off until the person turns it on; the choice is remembered on this device (NARRATION_KEY).
 *   * Stop silences it at once and drops what was waiting; nothing said is repeated after a stop or a reload of the page
 *     (what was said is kept for the document in this tab, NARRATED_KEY).
 *   * The browser's own voice only in V2; without one, the captions alone.
 *   * Independent of processing: it reads the events the page already has and never calls the server.
 */

export const NARRATION_KEY = "assistant-narration";
/** The language the assistant last answered in (written by the conversation, D-082); Hinglish when none. */
export const LANGUAGE_KEY = "assistant-language";
const NARRATED_KEY = (documentId: string) => `narrated:${documentId}`;
/** Events that arrive together are said together: this long after the last new event. */
export const NARRATION_SETTLE_MS = 800;
const VOICE_LANG: Record<NarrationLang, string> = { hinglish: "hi-IN", hi: "hi-IN", en: "en-IN" };
const HTML_LANG: Record<NarrationLang, string> = { hinglish: "hi-Latn", hi: "hi", en: "en" };

export interface Speaker {
  readonly available: boolean;
  speak(text: string, lang: NarrationLang): Promise<void>;
  stop(): void;
}

function read(storage: "local" | "session", key: string): string | null {
  try {
    return (storage === "local" ? localStorage : sessionStorage).getItem(key);
  } catch {
    return null;
  }
}
function write(storage: "local" | "session", key: string, value: string) {
  try {
    (storage === "local" ? localStorage : sessionStorage).setItem(key, value);
  } catch {
    // Lasts for this page only.
  }
}

/** The browser's own voice (speechSynthesis). A line that never reports its end does not hold the queue. */
export function browserSpeaker(): Speaker {
  const synth = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
  let finish: (() => void) | null = null;
  return {
    available: synth !== null,
    speak(text, lang) {
      if (!synth) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const limit = setTimeout(done, 4000 + text.length * 150);
        function done() {
          clearTimeout(limit);
          finish = null;
          resolve();
        }
        finish = done;
        const u = new SpeechSynthesisUtterance(text);
        u.lang = VOICE_LANG[lang];
        u.onend = u.onerror = () => done();
        synth.speak(u);
      });
    },
    stop() {
      synth?.cancel();
      finish?.();
    },
  };
}

/** What the server said about one spoken line: audio to play, or why there is none. */
type ServerAnswer = { audio: Blob } | { refused: "off" | "busy" | "failed" };

/**
 * D-126 (V3): the assistant's own voice (Gnani, through `/api/voice/speech` with its reservations and limits, D-086),
 * falling back to the browser's voice for any line the server does not speak. A line said again in this session (the
 * same words, the same language) is played from memory, not requested again. When the server says spoken replies are
 * off on this installation, it is not asked again this session.
 */
export function serviceSpeaker({ fallback = browserSpeaker(), fetchFn = (input: RequestInfo, init?: RequestInit) => fetch(input, init), play = playBlob, playStream = streamPlayer() }: { fallback?: Speaker; fetchFn?: (input: RequestInfo, init?: RequestInit) => Promise<Response>; play?: (audio: Blob, signal: AbortSignal) => Promise<void>; playStream?: StreamPlayer | null } = {}): Speaker & { readonly served: number; readonly fellBack: number } {
  const cache = new Map<string, Blob>();
  let off = false;
  // Streamed speech (D-126 server route, player 2026-11-15): first sound after ~0.7 s instead of the whole file
  // (~2.5 s for 140 characters, measured in Production). Off when the browser cannot play a stream or the server says
  // streaming is not switched on; the whole-file request is used then, exactly as before.
  let streamOff = !playStream;
  let current: AbortController | null = null;
  const stats = { served: 0, fellBack: 0 };
  const ask = async (text: string, lang: NarrationLang, signal: AbortSignal): Promise<ServerAnswer> => {
    const key = `${lang}|${text}`;
    const hit = cache.get(key);
    if (hit) return { audio: hit };
    try {
      const r = await fetchFn("/api/voice/speech", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, language: lang }), signal });
      if (r.ok) {
        const audio = await r.blob();
        if (cache.size > 50) cache.delete(cache.keys().next().value!);
        cache.set(key, audio);
        return { audio };
      }
      const code = ((await r.json().catch(() => null)) as { code?: string; error?: { code?: string } } | null);
      const c = code?.code ?? code?.error?.code;
      if (c === "FEATURE_DISABLED") return { refused: "off" };
      return { refused: r.status === 429 || c === "RATE_LIMITED" ? "busy" : "failed" };
    } catch {
      return { refused: "failed" };
    }
  };
  const speaker = {
    available: true,
    get served() {
      return stats.served;
    },
    get fellBack() {
      return stats.fellBack;
    },
    async speak(text: string, lang: NarrationLang) {
      const control = new AbortController();
      current = control;
      const key = `${lang}|${text}`;
      if (!off && !streamOff && playStream && !cache.has(key)) {
        const streamed = await speakStreamed(text, lang, key, control.signal);
        if (streamed === "played" || control.signal.aborted) return;
        if (streamed === "not_played") {
          // The stream arrived but the browser would not play it (e.g. no permission to play sound yet).
          stats.fellBack++;
          if (fallback.available) await fallback.speak(text, lang);
          return;
        }
        // "unavailable": the whole-file request below, as before.
      }
      const answer: ServerAnswer = off ? { refused: "off" } : await ask(text, lang, control.signal);
      if (control.signal.aborted) return;
      if ("audio" in answer) {
        try {
          await play(answer.audio, control.signal);
          stats.served++;
          return;
        } catch {
          // The browser would not play it (e.g. no permission to play sound yet): the browser's voice says it instead.
        }
      } else if (answer.refused === "off") off = true;
      if (control.signal.aborted) return;
      stats.fellBack++;
      if (fallback.available) await fallback.speak(text, lang);
    },
    stop() {
      current?.abort();
      current = null;
      fallback.stop();
    },
  };
  /** One line through the streamed route: "played", "not_played" (the browser refused to start it) or "unavailable". */
  async function speakStreamed(text: string, lang: NarrationLang, key: string, signal: AbortSignal): Promise<"played" | "not_played" | "unavailable"> {
    let r: Response;
    try {
      r = await fetchFn("/api/voice/speech/stream", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, language: lang }), signal });
    } catch {
      return "unavailable";
    }
    if (!r.ok || !r.body) {
      const err = (await r.json().catch(() => null)) as { error?: { code?: string } } | null;
      if (err?.error?.code === "FEATURE_DISABLED") streamOff = true;
      return "unavailable";
    }
    try {
      const audio = await playStream!(r, signal);
      if (cache.size > 50) cache.delete(cache.keys().next().value!);
      cache.set(key, audio);
      stats.served++;
      return "played";
    } catch (e) {
      // Started and then broke: what was heard is not said again; never started: say it another way.
      return e instanceof StreamNotStarted ? "not_played" : "played";
    }
  }
  return speaker;
}

/** Plays an audio/mpeg response while it arrives; resolves with the whole audio (for replay from memory). */
export type StreamPlayer = (response: Response, signal: AbortSignal) => Promise<Blob>;
/** The browser would not start the stream (unsupported, or no permission to play sound yet): nothing was heard. */
export class StreamNotStarted extends Error {}

/** A MediaSource player for MP3 streams, or null where the browser cannot play one (the whole-file path is used). */
export function streamPlayer(): StreamPlayer | null {
  if (typeof window === "undefined" || typeof MediaSource === "undefined" || !MediaSource.isTypeSupported?.("audio/mpeg")) return null;
  return async (response, signal) => {
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    const audio = new Audio(url);
    const chunks: Uint8Array[] = [];
    let started = false;
    const reader = response.body!.getReader();
    const stopAll = () => {
      audio.pause();
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", stopAll, { once: true });
    try {
      await new Promise<void>((resolve) => source.addEventListener("sourceopen", () => resolve(), { once: true }));
      const buffer = source.addSourceBuffer("audio/mpeg");
      const append = (chunk: Uint8Array) =>
        new Promise<void>((resolve, reject) => {
          buffer.addEventListener("updateend", () => resolve(), { once: true });
          buffer.addEventListener("error", () => reject(new Error("audio stream could not be decoded")), { once: true });
          buffer.appendBuffer(chunk as BufferSource);
        });
      // Playback starts as soon as the browser has enough audio; appending must go on meanwhile (awaiting play() here
      // before the next chunk deadlocks: found in a real Chrome run against Production, 2026-11-15).
      let playing: Promise<void> | null = null;
      let refused = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted || refused) break;
        if (!value?.length) continue;
        chunks.push(value);
        await append(value);
        playing ??= audio.play().then(
          () => void (started = true),
          () => void (refused = true),
        );
      }
      if (source.readyState === "open" && !refused) source.endOfStream();
      if (playing) await playing;
      if (refused || !started) throw new StreamNotStarted(refused ? "the browser would not start the audio" : "no audio arrived");
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const limit = setTimeout(resolve, 30_000);
        const end = () => (clearTimeout(limit), resolve());
        audio.onended = end;
        audio.onerror = end;
        signal.addEventListener("abort", end, { once: true });
      });
      return new Blob(chunks as BlobPart[], { type: "audio/mpeg" });
    } catch (e) {
      stopAll();
      throw e;
    } finally {
      signal.removeEventListener("abort", stopAll);
      URL.revokeObjectURL(url);
    }
  };
}

/** Plays audio until it ends, fails or is stopped. A file that never reports its end is cut after a while. */
async function playBlob(audio: Blob, signal: AbortSignal): Promise<void> {
  const url = URL.createObjectURL(audio);
  try {
    await new Promise<void>((resolve, reject) => {
      const a = new Audio(url);
      const limit = setTimeout(resolve, 30_000);
      const end = () => {
        clearTimeout(limit);
        resolve();
      };
      signal.addEventListener("abort", () => {
        a.pause();
        end();
      });
      a.onended = end;
      a.onerror = () => {
        clearTimeout(limit);
        reject(new Error("audio could not be played"));
      };
      a.play().catch((e) => {
        clearTimeout(limit);
        reject(e);
      });
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface Narration {
  /** null: never chosen on this device (off). */
  choice: "on" | "off" | null;
  on: boolean;
  setOn(on: boolean): void;
  stop(): void;
  caption: { text: string; lang: NarrationLang } | null;
  speaking: boolean;
  voiceAvailable: boolean;
  /** D-127: while held (a question is being asked or answered), nothing new is narrated; events wait and are combined. */
  hold(on: boolean): void;
  /** D-127: says an answer now (after stopping anything being said), with its caption. */
  say(text: string, lang: NarrationLang): Promise<void>;
}

/** The narration's language on this device (the assistant's language choice; Hinglish by default). */
export function narrationLanguage(): NarrationLang {
  return narrationLang(read("local", LANGUAGE_KEY));
}

/**
 * `autoStart` (Retailer page right after an upload, 2026-11-15): with no choice remembered on this device, the voice
 * starts by itself, since the upload click was the person's own action; it is not remembered as their choice, and an
 * earlier "off" always wins.
 */
export function useNarration({ documentId, events, speaker, settleMs = NARRATION_SETTLE_MS, autoStart = false }: { documentId: string; events: readonly ProgressEvent[]; speaker: Speaker; settleMs?: number; autoStart?: boolean }): Narration {
  const [choice, setChoice] = useState<"on" | "off" | null>(() => {
    const v = read("local", NARRATION_KEY);
    return v === "on" || v === "off" ? v : autoStart ? "on" : null;
  });
  const on = choice === "on";
  const [held, setHeld] = useState(false);
  const [caption, setCaption] = useState<Narration["caption"]>(null);
  const [speaking, setSpeaking] = useState(false);
  const said = useRef<Set<string>>(new Set(JSON.parse(read("session", NARRATED_KEY(documentId)) ?? "[]") as string[]));
  const queue = useRef<{ text: string; lang: NarrationLang }[]>([]);
  const playing = useRef(false);
  const generation = useRef(0);

  const remember = useCallback(
    (ids: string[]) => {
      for (const id of ids) said.current.add(id);
      write("session", NARRATED_KEY(documentId), JSON.stringify([...said.current].slice(-200)));
    },
    [documentId],
  );

  const play = useCallback(async () => {
    if (playing.current) return;
    playing.current = true;
    const gen = generation.current;
    setSpeaking(true);
    try {
      while (queue.current.length && gen === generation.current) {
        const next = queue.current.shift()!;
        setCaption(next);
        await speaker.speak(next.text, next.lang);
      }
    } finally {
      playing.current = false;
      if (gen === generation.current) setSpeaking(false);
    }
  }, [speaker]);

  const stop = useCallback(() => {
    generation.current++;
    queue.current = [];
    speaker.stop();
    playing.current = false;
    setSpeaking(false);
  }, [speaker]);

  // New events: wait until they settle, plan once, mark what the plan covers as said, then speak it.
  useEffect(() => {
    if (!on || held) return;
    const t = setTimeout(() => {
      const lines = planNarration(events, said.current);
      if (lines.length === 0) return;
      const lang = narrationLang(read("local", LANGUAGE_KEY));
      remember(lines.flatMap((l) => l.ids));
      // A newer update replaces what was still waiting to be said: never a backlog of out-of-date lines.
      queue.current = lines.map((l) => ({ text: narrationText(l, lang), lang }));
      if (!speaker.available) {
        setCaption(queue.current.at(-1)!);
        queue.current = [];
        return;
      }
      void play();
    }, settleMs);
    return () => clearTimeout(t);
  }, [events, on, held, settleMs, speaker, play, remember]);

  useEffect(() => () => stop(), [stop]);

  const setOn = (value: boolean) => {
    write("local", NARRATION_KEY, value ? "on" : "off");
    setChoice(value ? "on" : "off");
    if (!value) stop();
  };
  const hold = useCallback(
    (value: boolean) => {
      if (value) stop();
      setHeld(value);
    },
    [stop],
  );
  const say = useCallback(
    async (text: string, lang: NarrationLang) => {
      stop();
      setCaption({ text, lang });
      if (!speaker.available) return;
      queue.current = [{ text, lang }];
      await play();
    },
    [stop, speaker, play],
  );
  // An answer is shown even with voice updates off: it was asked for.
  return { choice, on, setOn, stop, caption: on || held ? caption : null, speaking, voiceAvailable: speaker.available, hold, say };
}

/** Listening for one question (D-127): it ends soon after the person stops, and gives up if nothing is said. */
export const QUESTION_ENDPOINT: Partial<EndpointConfig> = { endOfSpeechMs: 1400, noSpeechTimeoutMs: 7000, maxRecordingMs: 15000 };

export type AskState = "idle" | "listening" | "thinking" | "answering";
export interface AskDeps {
  /** The recording, transcribed by the app's speech service (Gnani REST, D-022). */
  transcribe: (audio: Uint8Array) => Promise<{ transcript: string; language?: string }>;
  /** The server's answer from the document's stored progress (D-127). */
  ask: (text: string, lastLanguage?: string) => Promise<{ text: string; lang: NarrationLang }>;
  startRecording?: StartRecording;
}

/**
 * Asking a question while the document is processed (D-127): pressing Ask stops what is being said and holds the
 * narration, records one question, has it transcribed and answered, says and shows the answer, then lets the narration
 * go on (what happened meanwhile is combined into one update). Pressing it again, or Stop, ends it at once.
 */
export function useAsk(narration: Narration, deps: AskDeps) {
  const [state, setState] = useState<AskState>("idle");
  const [heard, setHeard] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const turn = useRef(0);
  const recorder = useRef<{ stop(): Promise<Uint8Array>; cancel(): void } | null>(null);
  const { hold, say } = narration;
  const { transcribe, ask, startRecording = startMicRecording } = deps;

  const end = useCallback(() => {
    turn.current++;
    recorder.current?.cancel();
    recorder.current = null;
    setState("idle");
    hold(false);
  }, [hold]);

  const start = useCallback(async () => {
    const mine = ++turn.current;
    hold(true);
    setHeard(null);
    setProblem(null);
    setState("listening");
    const ep = new Endpointer(QUESTION_ENDPOINT);
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    let spoke = false;
    try {
      recorder.current = await startRecording(
        () => finish(),
        (level, atMs) => {
          const st = ep.push(level, atMs);
          if (st.heardSpeech) spoke = true;
          if (st.decision) finish();
        },
        () => finish(),
      );
    } catch (e) {
      if (mine !== turn.current) return;
      setProblem(e instanceof Error ? e.message : "The microphone could not be opened.");
      end();
      return;
    }
    await finished;
    if (mine !== turn.current || !recorder.current) return;
    const audio = await recorder.current.stop().catch(() => null);
    recorder.current = null;
    if (mine !== turn.current) return;
    if (!audio || !spoke) {
      setProblem("I didn't hear a question. Press Ask and try again.");
      end();
      return;
    }
    setState("thinking");
    try {
      const lastLanguage = read("local", LANGUAGE_KEY) ?? undefined;
      const words = await transcribe(audio);
      if (mine !== turn.current) return;
      if (!words.transcript.trim()) throw new Error("I didn't catch that. Press Ask and try again.");
      setHeard(words.transcript);
      const answer = await ask(words.transcript, words.language ?? lastLanguage);
      if (mine !== turn.current) return;
      write("local", LANGUAGE_KEY, answer.lang); // the conversation's language from now on (D-082)
      setState("answering");
      await say(answer.text, answer.lang);
    } catch (e) {
      if (mine === turn.current) setProblem(e instanceof Error ? e.message : "The question could not be answered.");
    } finally {
      if (mine === turn.current) end();
    }
  }, [ask, end, hold, say, startRecording, transcribe]);

  return { state, heard, problem, start, end };
}

/** The voice control and the caption of what is said; with `asking`, the Ask button (D-127). */
export function NarrationControl({ narration, asking }: { narration: Narration; asking?: ReturnType<typeof useAsk> }) {
  const { choice, on, setOn, stop, caption, speaking, voiceAvailable } = narration;
  const asks = asking ?? null;
  return (
    <div className="narration" data-narration={on ? "on" : "off"}>
      {choice === null ? (
        <button type="button" className="btn" onClick={() => setOn(true)}>
          Turn on voice updates
        </button>
      ) : (
        <button type="button" className="btn" aria-pressed={on} onClick={() => setOn(!on)}>
          {on ? "Voice updates: on" : "Voice updates: off"}
        </button>
      )}
      {asks && (
        <button type="button" className="btn" aria-pressed={asks.state !== "idle"} onClick={() => (asks.state === "idle" ? void asks.start() : asks.end())}>
          {asks.state === "listening" ? "Listening… (tap to stop)" : asks.state === "thinking" ? "Finding the answer…" : asks.state === "answering" ? "Answering (tap to stop)" : "Ask a question"}
        </button>
      )}
      {(on || asks?.state === "answering") && speaking && (
        <button type="button" className="btn" onClick={() => (asks?.state === "answering" ? asks.end() : stop())}>
          Stop
        </button>
      )}
      {asks?.heard && <span className="narration-note">You asked: “{asks.heard}”</span>}
      {asks?.problem && <span className="narration-note" role="alert">{asks.problem}</span>}
      {on && !voiceAvailable && <span className="narration-note">This browser has no voice: updates are shown here only.</span>}
      {caption && (
        <p className="narration-caption" role="status" aria-live="polite" lang={HTML_LANG[caption.lang]}>
          {caption.text}
        </p>
      )}
    </div>
  );
}
