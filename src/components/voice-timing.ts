"use client";

/**
 * D-161: timing of one voice command, from the Listening click to the Upload Doc page (2026-11-28, measured latency).
 * Production-safe: only names and milliseconds, never words, audio, ids or anything about the person. Kept in memory for
 * this tab (`window.__voiceTimings`, last 20 commands) and written once per command as one `console.info` line, so a
 * slow command can be traced in the browser without any server log or paid call.
 */
export type VoiceMark =
  | "listen_click"
  | "mic_started"
  | "speech_end"
  | "part_sent"
  | "recording_final"
  | "stt_request_start"
  | "stt_response"
  | "transcript_available"
  | "intent_start"
  | "intent_upload"
  | "command_request_start"
  | "command_response"
  | "handoff_start"
  | "upload_page_opened";

interface Run {
  marks: Partial<Record<VoiceMark, number>>;
  /** Wall-clock start, for matching with server records. */
  startedAt: string;
}

const MAX_RUNS = 20;
let current: Run | null = null;

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const store = (): Run[] => {
  if (typeof window === "undefined") return [];
  const w = window as unknown as { __voiceTimings?: Run[] };
  return (w.__voiceTimings ??= []);
};

/** A new command starts (the Listening click). */
export function startVoiceTiming() {
  current = { marks: { listen_click: now() }, startedAt: new Date().toISOString() };
  const runs = store();
  runs.push(current);
  if (runs.length > MAX_RUNS) runs.shift();
}

/** A point on the current command's path; the first one of each name counts (`at` for a moment already past). */
export function markVoice(name: VoiceMark, at: number = now()) {
  if (!current || current.marks[name] !== undefined) return;
  current.marks[name] = at;
}

/** The spans that matter, in ms (null where a point was not reached). */
export function voiceSpans(marks: Partial<Record<VoiceMark, number>>) {
  const d = (a: VoiceMark, b: VoiceMark) => (marks[a] !== undefined && marks[b] !== undefined ? Math.round(marks[b]! - marks[a]!) : null);
  const transcript = marks.transcript_available;
  return {
    speechEndToTranscript: d("speech_end", "transcript_available"),
    sttRequest: d("stt_request_start", "stt_response"),
    transcriptToIntent: d("transcript_available", "intent_upload"),
    intentToAnimation: d("intent_upload", "handoff_start"),
    transcriptToAnimation: transcript !== undefined ? d("transcript_available", "handoff_start") : null,
    speechEndToAnimation: d("speech_end", "handoff_start"),
    commandRoundTrip: d("command_request_start", "command_response"),
    animationToUploadPage: d("handoff_start", "upload_page_opened"),
  };
}

/** The current command has reached its end (the Upload Doc page, or a reply): written once to the console. */
export function finishVoiceTiming(outcome: string) {
  const run = current;
  if (!run) return;
  current = null;
  const base = run.marks.listen_click ?? 0;
  const at = Object.fromEntries(Object.entries(run.marks).map(([k, v]) => [k, Math.round((v as number) - base)]));
  if (typeof console !== "undefined") console.info("[voice-timing]", JSON.stringify({ outcome, at, spans: voiceSpans(run.marks) }));
}

/**
 * D-161 (measured: a request after ~30 s idle waited 10 s and then spent 9.7 s opening a new connection): keeps this
 * tab's connection to the app warm while the Voice Assistant is open, and opens it at the Listening click, so the
 * recording is not the first request after a long idle. A cheap read (`GET /api/voice/transcriptions`: whether voice is
 * on; no database write, no provider call), at most once per `minGapMs`.
 */
let lastWarm = 0;
export function warmVoiceConnection(minGapMs = 10_000) {
  if (typeof fetch !== "function" || typeof window === "undefined") return;
  const t = Date.now();
  if (t - lastWarm < minGapMs) return;
  lastWarm = t;
  void fetch("/api/voice/transcriptions?warm=1", { method: "GET", cache: "no-store", credentials: "same-origin" }).catch(() => undefined);
}
