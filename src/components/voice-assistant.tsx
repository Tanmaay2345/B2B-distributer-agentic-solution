"use client";

import { useEffect, useRef, useState } from "react";
import type { Action, Proposal, Transcription } from "@/domain/actions";
import { encodeWav } from "@/lib/wav";
import type { ActionOutcome, BatchView } from "@/server/service";
import { ApiError, api, postJson } from "./api";
import { ConfirmDialog } from "./confirm-dialog";
import { RECORDING_CONSTRAINTS, takeOpenedMicrophone } from "./microphone-permission";
import { valueCheckLabel } from "./value-check";
import { nothingChanged } from "./workflow";
import { withDemoPass } from "./demo-pass";

/**
 * Minimal voice/typed command control for the review screen (D-028). It only talks to
 * the existing endpoints: transcription → command interpretation → proposal → the
 * employee's confirmation → server applies. The screen is updated only from the
 * server's response after a successful confirm; on cancel or failure nothing changes.
 * Visual design is deliberately plain (Figma refinement comes later).
 */

export type VoicePhase =
  | "idle"
  | "listening"
  | "transcribing"
  | "understanding"
  | "clarification"
  | "confirmation"
  | "applying"
  | "done"
  | "failed";

export const PHASE_LABEL: Record<VoicePhase, string> = {
  idle: "Ready to listen",
  listening: "Listening…",
  transcribing: "Transcribing",
  understanding: "Understanding the command",
  clarification: "Clarification required",
  confirmation: "Confirmation required",
  applying: "Applying the change",
  done: "Completed successfully",
  failed: "Failed — retry available",
};

/** Browser recordings stop here at the latest (a safeguard, D-080); the server accepts at most 30 s (Gnani's limit). */
export const MAX_RECORDING_MS = 28_000;

export interface Recorder {
  /**
   * Stops and returns a mono WAV file. With `parts` (ms on the recording's clock) only those parts are kept, joined in
   * order: the spoken sentence without the silence around it and with long pauses shortened (D-080).
   */
  stop(parts?: { startMs: number; endMs: number }[]): Promise<Uint8Array>;
  /**
   * The given parts as a WAV file while recording goes on (D-081): a command spoken with pauses is sent in parts, each
   * part once. Optional: a recorder without it is stopped and sent whole.
   */
  snapshot?(parts: { startMs: number; endMs: number }[]): Promise<Uint8Array>;
  cancel(): void;
}
/**
 * `onLevel` (optional) receives the input loudness (RMS, 0–1) about ten times a second while recording, with the time
 * in ms on the recording's own clock (samples captured), for a live meter and end-of-speech detection (D-080).
 * `onInterrupted` (optional) is called when the microphone stops delivering audio (unplugged, taken by another app).
 */
export type StartRecording = (onAutoStop: () => void, onLevel?: (level: number, atMs: number) => void, onInterrupted?: () => void) => Promise<Recorder>;

/** Plain-language reason a microphone could not be opened (browser error names per the Media Capture spec). */
export function microphoneMessage(error: unknown): string {
  switch ((error as { name?: string })?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Microphone access is blocked. Allow the microphone for this site in the browser, or type the command instead.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone was found. Connect one, or type the command instead.";
    case "NotReadableError":
    case "AbortError":
      return "The microphone could not be started (it may be in use by another app). Try again, or type the command instead.";
    case "NotSupportedError":
      return "This browser cannot use a microphone here. Open the page in a current version of Chrome or Safari.";
    default:
      return "The microphone could not be started. Type the command instead.";
  }
}

/** The message for a failed start: a browser error is translated; the recorder's own message is kept. */
export function startFailureMessage(error: unknown): string {
  const name = (error as { name?: string })?.name;
  if (name && name !== "Error") return microphoneMessage(error);
  return error instanceof Error && error.message ? error.message : microphoneMessage(error);
}

/**
 * Development only (§E.14): the last recording exactly as it was sent, to listen to or save (for example as
 * eval/private/voice-own/v01.wav). Hidden in production builds; the audio never leaves the browser through it.
 */
export function DevRecordingLink({ audio }: { audio: Uint8Array | null }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!audio || typeof URL.createObjectURL !== "function") return;
    const u = URL.createObjectURL(new Blob([audio as BlobPart], { type: "audio/wav" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [audio]);
  if (process.env.NODE_ENV === "production" || !audio || !url) return null;
  return (
    <p className="small muted">
      Development check: last recording {Math.max(0, (audio.length - 44) / 32_000).toFixed(1)} s, {Math.round(audio.length / 1024)} KB, 16 kHz mono WAV —{" "}
      <a href={url} download="command.wav">download to listen</a>
    </p>
  );
}

/** Recordings shorter than this are not sent: a click, not a command. */
export const MIN_RECORDING_SECONDS = 0.5;

/**
 * TEMPORARY microphone diagnostics (D-049, added 2026-10-24 to find why a Chrome recording was not
 * sent; remove once the microphone acceptance test passes). Logs metadata only: permission state,
 * start/stop, audio format, sizes, durations, upload outcome. Never audio samples, transcripts or keys.
 * On in development builds; in a production build only if localStorage "mic-diagnostics" is "1".
 */
export function micLog(event: string, details: Record<string, unknown> = {}): void {
  let on = process.env.NODE_ENV !== "production";
  try {
    on ||= globalThis.localStorage?.getItem("mic-diagnostics") === "1";
  } catch {
    /* storage blocked: stay off */
  }
  if (on) console.info(`[mic] ${event}`, details);
}

/** Why the recorded samples should not be sent, or null if they are usable. */
export function recordingProblem(samples: Float32Array, sampleRate: number): string | null {
  if (samples.length === 0) return "No sound was captured: the microphone delivered no audio. Check that the right microphone is selected and not muted, then try again, or type the command instead.";
  const seconds = samples.length / sampleRate;
  if (seconds < MIN_RECORDING_SECONDS) return `The recording was too short (${seconds.toFixed(1)} s). Press Speak, say the whole command, then press Stop and send.`;
  if (samples.every((v) => v === 0)) return "The recording is completely silent: the microphone may be muted or blocked by the system. Check it, then try again, or type the command instead.";
  return null;
}

/** Records raw microphone samples with Web Audio (browsers' WebM is not accepted by Gnani). */
export const startMicRecording: StartRecording = async (onAutoStop, onLevel, onInterrupted) => {
  // Development only (removed from production builds): a test can set window.__testRecording to a WAV made with
  // textAsWav, so the offline mock speech provider is driven through the real Speak button (D-075).
  if (process.env.NODE_ENV !== "production") {
    const recording = (globalThis as { __testRecording?: Uint8Array }).__testRecording;
    if (recording) {
      micLog("test recording used (development only)", { bytes: recording.length });
      return { stop: async () => recording, cancel: () => {} };
    }
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    micLog("cannot record: no getUserMedia", { secureContext: globalThis.isSecureContext });
    throw new Error("This browser cannot record audio. Type the command instead.");
  }
  // The microphone is asked for first, with nothing awaited before it, so the request still belongs to the click that
  // started it (D-106); the permission state is only logged, alongside.
  void navigator.permissions
    ?.query({ name: "microphone" as PermissionName })
    .then((p) => micLog("start requested", { permission: p.state }), () => micLog("start requested", { permission: "unknown" }));
  let stream: MediaStream;
  try {
    // The click that opened the assistant may already have opened it: that stream is recorded from, not asked for twice.
    const handed = takeOpenedMicrophone();
    stream = (handed && (await handed)) ?? (await navigator.mediaDevices.getUserMedia(RECORDING_CONSTRAINTS));
  } catch (e) {
    micLog("microphone failed to start", { error: (e as { name?: string })?.name ?? "unknown" });
    // The browser's error name and its own reason stay with it (D-107): a refusal "by system" needs different steps.
    throw Object.assign(new Error(microphoneMessage(e), { cause: e }), { name: (e as { name?: string })?.name ?? "Error" });
  }
  const tracks = stream.getAudioTracks();
  micLog("microphone opened", { tracks: tracks.length, trackState: tracks[0]?.readyState, muted: tracks[0]?.muted, enabled: tracks[0]?.enabled });
  const ctx = new AudioContext();
  if (ctx.state === "suspended") {
    micLog("audio context suspended: resuming");
    await ctx.resume().catch(() => undefined); // a suspended context delivers no samples at all
  }
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but needs no separate worklet file; fine for short commands.
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let captured = 0;
  node.onaudioprocess = (e) => {
    const block = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(block);
    captured += block.length;
    if (onLevel) onLevel(Math.sqrt(block.reduce((n, v) => n + v * v, 0) / block.length), (captured / ctx.sampleRate) * 1000);
  };
  // The microphone went away mid-sentence (unplugged, muted by the system, taken by another app): nothing is sent.
  for (const track of tracks) track.onended = () => onInterrupted?.();
  source.connect(node);
  node.connect(ctx.destination);
  const started = Date.now();
  micLog("recording started", { audioContext: ctx.state, sampleRate: ctx.sampleRate, maxSeconds: MAX_RECORDING_MS / 1000 });
  const timer = setTimeout(onAutoStop, MAX_RECORDING_MS);
  const release = () => {
    clearTimeout(timer);
    for (const track of tracks) track.onended = null;
    node.disconnect();
    source.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close();
  };
  /** The recorded samples of `parts` (all so far without parts), joined with short fades; a problem stops it. */
  const encode = (parts: { startMs: number; endMs: number }[] | undefined, event: string, contextState: string) => {
    const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of chunks) {
      all.set(c, o);
      o += c.length;
    }
    // Only the spoken parts are sent: no silence before or after, and long pauses shortened (D-080).
    const at = (ms: number) => Math.max(0, Math.min(all.length, Math.round((ms / 1000) * ctx.sampleRate)));
    let samples = all;
    if (parts?.length) {
      const pieces = parts.map((p) => all.subarray(at(p.startMs), Math.max(at(p.startMs), at(p.endMs))));
      samples = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
      let w = 0;
      // A short fade at each join: a hard cut clicks, and speech recognition hears the click as a syllable.
      const fade = Math.round(0.02 * ctx.sampleRate);
      for (const piece of pieces) {
        samples.set(piece, w);
        if (pieces.length > 1) {
          for (let k = 0; k < Math.min(fade, piece.length); k++) {
            const g = k / fade;
            samples[w + k] *= g;
            samples[w + piece.length - 1 - k] *= g;
          }
        }
        w += piece.length;
      }
    }
    const problem = recordingProblem(samples, ctx.sampleRate);
    const wav = problem ? null : encodeWav(samples, ctx.sampleRate);
    micLog(event, {
      heldSeconds: (Date.now() - started) / 1000,
      trimmedFromSeconds: parts?.length ? Number((all.length / ctx.sampleRate).toFixed(2)) : null,
      parts: parts?.length ?? 0,
      audioContext: contextState,
      chunks: chunks.length,
      capturedSeconds: Number((samples.length / ctx.sampleRate).toFixed(2)),
      mimeType: "audio/wav",
      wavBytes: wav?.length ?? 0,
      notSent: problem ? problem.split(":")[0].split(" (")[0] : null,
    });
    if (problem) throw new Error(problem);
    return wav!;
  };
  return {
    async stop(parts) {
      const contextState = ctx.state;
      release();
      return encode(parts, "recording stopped", contextState);
    },
    // A part of the command so far, while recording goes on (D-081).
    async snapshot(parts) {
      return encode(parts, "recording part taken", ctx.state);
    },
    cancel: () => {
      micLog("recording discarded");
      release();
    },
  };
};

type Clarification = Extract<ActionOutcome, { status: "clarification_required" }>;
type Answer = Extract<ActionOutcome, { status: "answer" }>;
type Approval = Extract<ActionOutcome, { status: "approval_requested" }>;

const newRequestId = () => crypto.randomUUID();

export function VoiceAssistant({
  batchId,
  focusedRow,
  disabled,
  onView,
  startRecording = startMicRecording,
}: {
  batchId: string;
  /** The line selected on screen; "this product" refers to it. */
  focusedRow: { id: string; label: string } | null;
  disabled: boolean;
  /** Called only with a view returned by the server after a successful change. */
  onView: (view: BatchView) => void;
  startRecording?: StartRecording;
}) {
  const base = `/api/batches/${batchId}`;
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [transcript, setTranscript] = useState<string | null>(null);
  const [explanation, setExplanation] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [clarification, setClarification] = useState<Clarification | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  /** The number the employee confirms or corrects for a spoken/typed quantity or rate change. */
  const [checkedValue, setCheckedValue] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  /** Development only: the last recording, so it can be played back exactly as it was sent. */
  const [lastRecording, setLastRecording] = useState<{ url: string; seconds: number; bytes: number } | null>(null);
  const recorder = useRef<Recorder | null>(null);
  /** The last request, kept so "Try again" can resend it with the same idempotency key. */
  const lastRequest = useRef<(() => Promise<void>) | null>(null);

  /** Read when a request is (re)sent, so "Try again" after selecting a line uses that line. */
  const focused = useRef(focusedRow);
  useEffect(() => {
    focused.current = focusedRow;
  }, [focusedRow]);

  useEffect(() => () => recorder.current?.cancel(), []);

  /** After a dialog or a request, keyboard focus returns to the command box (it was disabled meanwhile). */
  const input = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (restoreFocus.current && !["listening", "transcribing", "understanding", "applying", "confirmation"].includes(phase)) {
      restoreFocus.current = false;
      input.current?.focus();
    }
  }, [phase]);

  const working = phase === "listening" || phase === "transcribing" || phase === "understanding" || phase === "applying";

  function reset() {
    setProposal(null);
    setClarification(null);
    setAnswer(null);
    setApproval(null);
    setExplanation(null);
  }

  function fail(error: unknown) {
    setPhase("failed");
    const message = (error as Error).message.trim();
    setExplanation(`${/[.!?]$/.test(message) ? message : `${message}.`} Nothing was changed.`);
  }

  /** Shows what the server understood; never changes data. */
  function handleOutcome(outcome: ActionOutcome) {
    setTranscript(outcome.status === "proposal_created" ? outcome.proposal.transcript : outcome.transcript);
    switch (outcome.status) {
      case "proposal_created": {
        const check = outcome.proposal.valueCheck;
        setProposal(outcome.proposal);
        // A possibly misheard number is not pre-filled: the employee types it.
        setCheckedValue(check && !check.mustRetype ? check.value : "");
        setDialogError(null);
        setExplanation(outcome.proposal.preview.question);
        setPhase("confirmation");
        return;
      }
      case "clarification_required":
        setClarification(outcome);
        setExplanation(outcome.message);
        setPhase("clarification");
        return;
      case "approval_requested":
        setApproval(outcome);
        setExplanation(outcome.message);
        setPhase(outcome.proposed.canConfirm ? "confirmation" : "clarification");
        return;
      case "answer":
        setAnswer(outcome);
        setExplanation(outcome.message);
        setPhase("done");
        return;
      case "unsupported":
        setExplanation(`${outcome.reason} Nothing was changed.`);
        setPhase("failed");
        return;
    }
  }

  async function interpret(body: { text?: string; transcriptionId?: string }) {
    const requestId = newRequestId();
    const run = async () => {
      setPhase("understanding");
      setClarification(null);
      const context = focused.current ? { focusedRowId: focused.current.id } : undefined;
      try {
        handleOutcome(await postJson<ActionOutcome>(`${base}/commands`, { ...body, requestId, context }));
      } catch (e) {
        fail(e);
      }
    };
    lastRequest.current = run;
    await run();
  }

  /** Discards the recording in progress; nothing is sent. */
  function cancelListening() {
    recorder.current?.cancel();
    recorder.current = null;
    setPhase("idle");
    setExplanation("Recording discarded. Nothing was sent.");
  }

  async function startListening() {
    reset();
    setTranscript(null);
    try {
      recorder.current = await startRecording(() => void stopListening());
      setPhase("listening");
    } catch (e) {
      fail(e);
    }
  }

  async function stopListening() {
    const rec = recorder.current;
    if (!rec) return;
    recorder.current = null;
    setPhase("transcribing");
    let audio: Uint8Array;
    try {
      audio = await rec.stop();
    } catch (e) {
      return fail(e);
    }
    if (process.env.NODE_ENV !== "production" && typeof URL.createObjectURL === "function") {
      const seconds = Math.max(0, (audio.length - 44) / 32_000);
      setLastRecording((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return { url: URL.createObjectURL(new Blob([audio as BlobPart], { type: "audio/wav" })), seconds, bytes: audio.length };
      });
    }
    const requestId = newRequestId();
    const run = async () => {
      setPhase("transcribing");
      const form = new FormData();
      form.append("audio", new Blob([audio as BlobPart], { type: "audio/wav" }), "command.wav");
      form.append("requestId", requestId);
      form.append("batchId", batchId);
      let transcription: Transcription;
      micLog("upload started", { endpoint: "/api/voice/transcriptions", mimeType: "audio/wav", bytes: audio.length });
      try {
        ({ transcription } = await withDemoPass(() => api<{ transcription: Transcription }>("/api/voice/transcriptions", { method: "POST", body: form })));
      } catch (e) {
        micLog((e as ApiError).code === "NETWORK" ? "upload failed: not delivered" : "upload delivered, server answered with an error", { code: (e as ApiError).code ?? (e as Error).name });
        return fail(e);
      }
      micLog("upload succeeded", { transcriptionId: transcription.id });
      setTranscript(transcription.transcript);
      await interpret({ transcriptionId: transcription.id });
    };
    lastRequest.current = run;
    await run();
  }

  async function sendText(e: React.FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    reset();
    setTranscript(t);
    await interpret({ text: t });
  }

  /** The employee picked one of the candidates: preview that exact target by id. */
  async function choose(candidateId: string) {
    const c = clarification;
    if (!c?.action) return;
    const action = { ...c.action, [c.slot]: { id: candidateId } } as Action;
    // A picked line is identified by its id alone (it may sit under a different retailer than was said).
    if (c.slot === "product" && "retailer" in action && action.action !== "add_order_line" && action.action !== "update_retailer") delete (action as { retailer?: unknown }).retailer;
    setClarification(null);
    setPhase("understanding");
    try {
      handleOutcome(await postJson<ActionOutcome>(`${base}/actions/preview`, { action, requestId: newRequestId() }));
    } catch (e) {
      fail(e);
    }
  }

  /**
   * Spoken/typed quantity or rate: the server only applies it with the exact number the
   * employee confirmed. A different number first becomes a corrected proposal (validated
   * on the server), which is then confirmed with that number — one click, nothing guessed.
   */
  async function confirmValue(p: Proposal) {
    const check = p.valueCheck!;
    const typed = checkedValue.trim();
    if (!typed) {
      setDialogError(`Type the ${check.field} to confirm it.`);
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    let target = p;
    try {
      if (Number(typed) !== Number(check.value)) {
        const corrected = await postJson<ActionOutcome>(`${base}/proposals/${p.id}/correct`, { value: typed });
        if (corrected.status !== "proposal_created") throw new Error("The correction could not be prepared.");
        target = corrected.proposal;
        setProposal(target); // the old proposal is superseded on the server
      }
      restoreFocus.current = true;
      setPhase("applying");
      const decision = await postJson<{ view: BatchView }>(`${base}/proposals/${target.id}/confirm`, { confirmedValue: typed });
      onView(decision.view); // only now does the screen change
      setExplanation(`Done: ${target.preview.question.replace(/\s*\(currently [^)]*\)/, "").replace(/\?$/, "")}.`);
      setProposal(null);
      setPhase("done");
    } catch (e) {
      const err = e as ApiError;
      if (err.code === "VALIDATION_FAILED") {
        // An impossible number (0, negative, too large…): stay in the dialog, nothing changed.
        setDialogError(nothingChanged(err.message));
        setPhase("confirmation");
      } else {
        setProposal(null);
        fail(err);
      }
    } finally {
      setDialogBusy(false);
    }
  }

  async function confirm() {
    if (proposal?.valueCheck) return confirmValue(proposal);
    restoreFocus.current = true;
    setPhase("applying");
    try {
      if (proposal) {
        const decision = await postJson<{ view: BatchView }>(`${base}/proposals/${proposal.id}/confirm`, {});
        onView(decision.view); // only now does the screen change
        setExplanation(`Done: ${proposal.preview.question.replace(/\s*\(currently [^)]*\)/, "").replace(/\?$/, "")}.`);
      } else if (approval) {
        onView(await postJson<BatchView>(`${base}/confirm`, { revision: approval.proposed.revision }));
        setExplanation(`Approved: ${approval.proposed.orders.length} draft order(s) created. Nothing was invoiced or posted.`);
      }
      setProposal(null);
      setApproval(null);
      setPhase("done");
    } catch (e) {
      const err = e as ApiError;
      setProposal(null);
      setApproval(null);
      fail(err);
    }
  }

  async function cancel() {
    restoreFocus.current = true;
    const p = proposal;
    setProposal(null);
    setApproval(null);
    setPhase("idle");
    setExplanation("Cancelled. Nothing was changed.");
    if (p) await postJson(`${base}/proposals/${p.id}/reject`, {}).catch(() => undefined); // expires on its own if this fails
  }

  const dialog = phase === "confirmation" && (proposal || approval);

  return (
    <section className="panel voice" aria-labelledby="voice-h">
      {dialog && (
        <ConfirmDialog
          question={proposal ? proposal.preview.question : `Approve this document and create ${approval!.proposed.orders.length} draft order(s), one per retailer?`}
          details={proposal ? proposal.reasons : ["Draft orders only: nothing is invoiced, posted to Diamond, paid or charged."]}
          confirmLabel={proposal ? proposal.preview.confirmLabel : "Approve & populate"}
          busy={dialogBusy}
          confirmDisabled={Boolean(proposal?.valueCheck) && !checkedValue.trim()}
          onConfirm={confirm}
          onCancel={cancel}
        >
          {proposal?.valueCheck && (
            <div className="value-check">
              <label htmlFor="voice-value-check">
                {valueCheckLabel(proposal.valueCheck)}
              </label>
              <input
                id="voice-value-check"
                inputMode="decimal"
                autoComplete="off"
                value={checkedValue}
                onChange={(e) => {
                  setCheckedValue(e.target.value);
                  setDialogError(null);
                }}
                aria-describedby={dialogError ? "voice-value-error" : undefined}
              />
              <span className="small muted"> was {proposal.valueCheck.before ?? "not set or unreadable"}</span>
              {dialogError && (
                <p id="voice-value-error" className="small error-text" role="alert">
                  {dialogError}
                </p>
              )}
            </div>
          )}
        </ConfirmDialog>
      )}
      <h2 id="voice-h">Voice assistant</h2>
      <p className="voice-status" role="status" aria-live="polite">
        <span className={`dot ${phase}`} aria-hidden="true" /> {PHASE_LABEL[phase]}
      </p>
      {transcript && (
        <p className="small">
          <span className="muted">Heard:</span> “{transcript}”
        </p>
      )}
      {explanation && <p className="msg">{explanation}</p>}

      {clarification && (
        <div className="small">
          {clarification.candidates.length > 0 ? (
            <div className="actions">
              {clarification.candidates.map((c) => (
                <button key={c.id} className="btn" disabled={disabled} onClick={() => choose(c.id)}>
                  {c.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      )}
      {approval && !approval.proposed.canConfirm && (
        <ul className="small">
          {approval.blocking.map((i, n) => (
            <li key={n}>{i.message}</li>
          ))}
        </ul>
      )}
      {answer && answer.items.length > 0 && (
        <ul className="small">
          {answer.items.map((i, n) => (
            <li key={n}>{i.message}</li>
          ))}
        </ul>
      )}

      <div className="actions">
        {phase === "listening" ? (
          <>
            <button className="btn primary" onClick={() => void stopListening()}>Stop and send</button>
            <button className="btn" onClick={cancelListening}>Discard recording</button>
          </>
        ) : (
          <button className="btn primary" disabled={disabled || working} onClick={() => void startListening()}>
            🎤 Speak a command
          </button>
        )}
        {(phase === "failed" || (phase === "clarification" && clarification?.candidates.length === 0)) && lastRequest.current && (
          <button className="btn" disabled={disabled} onClick={() => void lastRequest.current?.()}>Try again</button>
        )}
      </div>
      {process.env.NODE_ENV !== "production" && lastRecording && (
        <p className="small muted">
          Development check: last recording {lastRecording.seconds.toFixed(1)} s, {Math.round(lastRecording.bytes / 1024)} KB, 16 kHz mono WAV —{" "}
          <a href={lastRecording.url} download="command.wav">download to listen</a>
        </p>
      )}
      <form className="voice-text" onSubmit={sendText}>
        <label htmlFor="voice-text-input" className="small muted">Or type it</label>
        <input
          ref={input}
          id="voice-text-input"
          value={text}
          maxLength={500}
          placeholder="e.g. Change cooking oil quantity to 12 for Sharma Store"
          onChange={(e) => setText(e.target.value)}
          disabled={disabled || working}
        />
        <button className="btn" type="submit" disabled={disabled || working || !text.trim()}>Send</button>
      </form>
      <p className="small muted">
        {focusedRow ? <>Selected line: <strong>{focusedRow.label}</strong> (“this product”).</> : "Select a line to refer to it as “this product”."} Every change asks for
        your confirmation first.
      </p>
    </section>
  );
}
