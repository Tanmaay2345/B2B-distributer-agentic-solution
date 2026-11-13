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
