"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { narrationLang, narrationText, planNarration, type NarrationLang } from "@/domain/narration";
import type { ProgressEvent } from "@/domain/progress-events";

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
export function serviceSpeaker({ fallback = browserSpeaker(), fetchFn = (input: RequestInfo, init?: RequestInit) => fetch(input, init), play = playBlob }: { fallback?: Speaker; fetchFn?: (input: RequestInfo, init?: RequestInit) => Promise<Response>; play?: (audio: Blob, signal: AbortSignal) => Promise<void> } = {}): Speaker & { readonly served: number; readonly fellBack: number } {
  const cache = new Map<string, Blob>();
  let off = false;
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
  return speaker;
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
}

export function useNarration({ documentId, events, speaker, settleMs = NARRATION_SETTLE_MS }: { documentId: string; events: readonly ProgressEvent[]; speaker: Speaker; settleMs?: number }): Narration {
  const [choice, setChoice] = useState<"on" | "off" | null>(() => {
    const v = read("local", NARRATION_KEY);
    return v === "on" || v === "off" ? v : null;
  });
  const on = choice === "on";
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
    if (!on) return;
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
  }, [events, on, settleMs, speaker, play, remember]);

  useEffect(() => () => stop(), [stop]);

  const setOn = (value: boolean) => {
    write("local", NARRATION_KEY, value ? "on" : "off");
    setChoice(value ? "on" : "off");
    if (!value) stop();
  };
  return { choice, on, setOn, stop, caption: on ? caption : null, speaking, voiceAvailable: speaker.available };
}

/** The voice control and the caption of what is said. */
export function NarrationControl({ narration }: { narration: Narration }) {
  const { choice, on, setOn, stop, caption, speaking, voiceAvailable } = narration;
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
      {on && speaking && (
        <button type="button" className="btn" onClick={stop}>
          Stop
        </button>
      )}
      {on && !voiceAvailable && <span className="narration-note">This browser has no voice: updates are shown here only.</span>}
      {caption && (
        <p className="narration-caption" role="status" aria-live="polite" lang={HTML_LANG[caption.lang]}>
          {caption.text}
        </p>
      )}
    </div>
  );
}
