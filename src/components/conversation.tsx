"use client";

import { useEffect, useRef, useState } from "react";
import type { Proposal, Transcription } from "@/domain/actions";
import type { Issue, ReviewState } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import type { NavigationTarget } from "@/server/voice/ports";
import type { Carry } from "@/server/voice/understand";
import { newRequestId, type ApiError } from "./api";
import { ProposalCard } from "./assistant";
import {
  CONFIRM_FIRST,
  EXAMPLES,
  PHASE_WORDS,
  SAY,
  appliedText,
  askText,
  startingText,
  confirmLabel,
  confirmQuestion,
  doneText,
  focusLabel,
  greeting,
  itemText,
  proposalFocus,
  refusal,
  workingOn,
  type FocusTarget,
  type Lang,
  type VoiceState,
} from "./conversation-text";
import { MAX_RECORDING_MS, startFailureMessage, startMicRecording, type Recorder, type StartRecording } from "./voice-assistant";
import { RELOAD_CODES, recoveryHint } from "./workflow";

/**
 * The voice-first assistant beside the retailer tables (D-075, D-078). There is no text box and no chat log: the
 * employee taps the microphone (or it opens listening when the screen opens), speaks, and the screen shows one state at a
 * time — ready, listening (live waveform), processing, working/confirmation (the proposed change, with the retailer and
 * line marked in the tables), done or error with retry. It is a different face on the same path as the command box
 * (D-021): a recording transcribed on the server (Gnani) → the command interpreter → validated → audited. A complete,
 * clearly heard change of a value, an addition or an undo is applied at once and can be undone (D-079); a missing or
 * unclear part is asked about (one question; a doubtful number as choices); removing or moving a line is confirmed with
 * one tap. Nothing is ever typed, and it never approves orders.
 * It speaks Hinglish by default, or English (D-076); the words come from conversation-text.ts and are read aloud by the
 * speech service (Gnani) or, when none is configured or it fails, by the browser's own voice.
 */
export type ConversationPhase = VoiceState;

type Tone = "working" | "ok" | "warn" | "error";
interface Item {
  message: string;
  target?: FocusTarget;
}
type Answer = Extract<ActionOutcome, { status: "answer" }>;
/** What the assistant is saying now: shown big on the screen and read aloud. */
interface Reply {
  text: string;
  tone?: Tone;
  /** The server's exact words when the reply is a translation that leaves something out. */
  detail?: string | null;
  items?: Item[];
  table?: Answer["table"];
}

/** An outcome still waiting for the employee: a change to confirm, or a question with choices. */
type Waiting = Extract<ActionOutcome, { status: "proposal_created" }> | Extract<ActionOutcome, { status: "clarification_required" }>;

const errorText = (e: ApiError) => [e.message, recoveryHint(e.code)].filter(Boolean).join(" ");
/** Failures worth sending the same recording or transcription again for; anything else asks the employee to speak again. */
const TRANSIENT = new Set(["NETWORK", "SPEECH_FAILED", "RATE_LIMITED", "INTERNAL", "SERVICE_UNAVAILABLE"]);
/** Simple end-of-speech detection on the input loudness (RMS): speech above SPEECH, then QUIET_MS below QUIET stops. */
const SPEECH = 0.03;
const QUIET = 0.012;
const QUIET_MS = 1500;
const NOTHING_HEARD_MS = 8000;
const WAVE_BARS = 28;
/** The shared microphone messages offer typing instead, which this screen does not have. */
const noTyping = (message: string) => message.replace(/,? or type the command instead/i, "").replace(/\s*Type the command instead\./i, "");
const LANG_KEY = "assistant-language";
const MUTE_KEY = "assistant-muted";
function saved(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice then lasts for this page only.
  }
}

export function ConversationPanel({
  review,
  issues,
  disabled,
  transcribe,
  interpret,
  command,
  decide,
  resolveClarification,
  cancelClarification,
  startRecording = startMicRecording,
  onFocus,
  onAttention,
  onNavigate,
  onPendingChange,
  onProposalChange,
  closedProposalIds = [],
  speak,
  browserVoice = typeof window !== "undefined" && "speechSynthesis" in window,
  initialLang,
  onLangChange,
  voiceEnabled = true,
  autoListen = false,
}: {
  review: ReviewState;
  issues: Issue[];
  disabled: boolean;
  /** A recording → POST /api/voice/transcriptions (refused when speech is off). */
  transcribe: (audio: Uint8Array, requestId?: string) => Promise<Transcription>;
  /** A transcription → POST /api/batches/:id/commands { transcriptionId }. */
  interpret: (transcriptionId: string, requestId?: string, extra?: { carry?: Carry }) => Promise<ActionOutcome>;
  /** A command without a recording (D-079): a number chosen on screen, or "undo"; same server path, applied when clear. */
  command?: (text: string, extra?: { carry?: Carry; chosenValue?: string }) => Promise<ActionOutcome>;
  /** Confirms or rejects on the server; resolves with the proposal actually applied (a corrected number). */
  decide: (proposal: Proposal, confirm: boolean, confirmedValue?: string) => Promise<Proposal | void>;
  resolveClarification: (clarificationId: string, candidateId: string) => Promise<ActionOutcome>;
  cancelClarification: (clarificationId: string) => Promise<unknown>;
  startRecording?: StartRecording;
  /** The retailer/line the assistant is working on (null when it has finished). */
  onFocus: (target: FocusTarget | null) => void;
  /** Cells to point out (missing information); empty clears them. */
  onAttention: (targets: FocusTarget[]) => void;
  onNavigate: (to: NavigationTarget, retailer?: string) => void;
  onPendingChange?: (pending: boolean) => void;
  onProposalChange?: (proposal: Proposal | null) => void;
  closedProposalIds?: string[];
  /** Reply text → audio from the speech service (POST /api/voice/speech); null when none is configured. */
  speak?: (text: string) => Promise<Blob | null>;
  /** The browser's own voice (speechSynthesis), used when the service is off or fails. */
  browserVoice?: boolean;
  initialLang?: Lang;
  /** Tells the page the conversation's language, so the tables' notes match it. */
  onLangChange?: (lang: Lang) => void;
  /** False when speech recognition is off on this installation: the microphone cannot be used. */
  voiceEnabled?: boolean;
  /** Start listening as soon as the screen opens (the browser asks for the microphone first). */
  autoListen?: boolean;
}) {
  const [lang, setLangState] = useState<Lang>(() => initialLang ?? (saved(LANG_KEY) === "english" ? "english" : "hinglish"));
  useEffect(() => onLangChange?.(lang), [lang, onLangChange]);
  const say_ = SAY[lang];
  /** The greeting describes the document as it was read; it follows the language toggle. */
  const opening = useRef({ review, issues });
  const [phase, setPhase] = useState<VoiceState>("ready");
  const [reply, setReply] = useState<Reply | null>(null);
  const [heard, setHeard] = useState<string | null>(null);
  const [waiting, setWaitingState] = useState<Waiting | null>(null);
  /** The change being worked on, kept after it is saved so the done screen can name it. */
  const [current, setCurrent] = useState<Proposal | null>(null);
  /** Applied at once (D-079): no confirmation step in the progress list. */
  const [direct, setDirect] = useState(false);
  /** The last change applied by voice, for the Undo button. */
  const [lastApplied, setLastApplied] = useState<Proposal | null>(null);
  /** A question about one part of a command (D-079), with the numbers to choose from when the number is in doubt. */
  const [asked, setAsked] = useState<{ options?: string[]; carry: Carry } | null>(null);
  /** What the conversation is about (the server's names), sent with the next command so it can leave parts out. */
  const carry = useRef<Carry | undefined>(undefined);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The document as it was when that change was proposed, so a removed or moved line can still be named. */
  const currentReview = useRef<ReviewState | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const [levels, setLevels] = useState<number[]>([]);
  const [seconds, setSeconds] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(() => saved(MUTE_KEY) === "1");
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const recorder = useRef<Recorder | null>(null);
  const vad = useRef({ started: 0, spoke: false, quietSince: null as number | null });
  const reviewRef = useRef(review);
  reviewRef.current = review;
  /** Replies are read one after another, never over each other; a new generation drops what is still queued. */
  const speechQueue = useRef<Promise<void>>(Promise.resolve());
  const speechGen = useRef(0);
  const player = useRef<{ audio: HTMLAudioElement | null; done: () => void } | null>(null);

  const setLang = (l: Lang) => {
    setLangState(l);
    save(LANG_KEY, l);
  };

  function stopSpeaking() {
    speechGen.current++;
    player.current?.audio?.pause();
    player.current?.done();
    player.current = null;
    if (browserVoice) window.speechSynthesis?.cancel();
    setSpeaking(false);
  }

  useEffect(
    () => () => {
      recorder.current?.cancel();
      stopSpeaking();
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  useEffect(() => {
    if (phase !== "listening") return;
    setSeconds(0);
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);
  // The success screen returns to ready by itself.
  useEffect(() => {
    if (phase !== "done" || speaking) return;
    const t = setTimeout(() => setPhase((p) => (p === "done" ? "ready" : p)), 5000);
    return () => clearTimeout(t);
  }, [phase, speaking]);

  /** Reads one reply aloud: the speech service first, the browser's voice if it is off or fails. */
  function readAloud(words: string) {
    if (mutedRef.current || !words) return;
    const gen = speechGen.current;
    speechQueue.current = speechQueue.current.then(async () => {
      if (gen !== speechGen.current) return;
      setSpeaking(true);
      try {
        const audio = speak ? await speak(words).catch(() => null) : null;
        if (gen !== speechGen.current) return;
        if (audio) {
          const url = URL.createObjectURL(audio);
          await new Promise<void>((done) => {
            const a = new Audio(url);
            player.current = { audio: a, done };
            a.onended = a.onerror = () => done();
            a.play().catch(() => done());
          });
          URL.revokeObjectURL(url);
        } else if (browserVoice) {
          await new Promise<void>((done) => {
            const u = new SpeechSynthesisUtterance(words);
            u.lang = lang === "hinglish" ? "hi-IN" : "en-IN";
            player.current = { audio: null, done };
            u.onend = u.onerror = () => done();
            window.speechSynthesis.speak(u);
          });
        }
      } finally {
        if (gen === speechGen.current) {
          player.current = null;
          setSpeaking(false);
        }
      }
    });
  }

  const tell = (r: Reply) => {
    setReply(r);
    readAloud(r.text);
  };

  const setWaiting = (w: Waiting | null) => {
    setWaitingState(w);
    const proposal = w?.status === "proposal_created" ? w.proposal : null;
    onPendingChange?.(Boolean(proposal));
    onProposalChange?.(proposal);
  };

  /** Turns one server answer into what the assistant says and shows, and what the tables mark. */
  function respond(o: ActionOutcome) {
    onAttention([]);
    setAsked(null);
    const r = reviewRef.current;
    if ("carry" in o && o.carry) carry.current = o.carry;
    switch (o.status) {
      case "applied": {
        // Applied at once: say what is being done, show the change saved in the table, then say it is done.
        onFocus(proposalFocus(o.proposal, r));
        currentReview.current = r;
        setCurrent(o.proposal);
        setDirect(true);
        setLastApplied(o.proposal);
        setReply({ text: startingText(o.proposal, r, lang), tone: "working" });
        setPhase("applying");
        if (doneTimer.current) clearTimeout(doneTimer.current);
        doneTimer.current = setTimeout(() => {
          tell({ text: appliedText(o.proposal, r, lang), tone: "ok" });
          setPhase("done");
        }, 700);
        return;
      }
      case "ask": {
        setAsked({ options: o.options, carry: o.carry });
        tell({ text: askText(o.missing, o.message, o.carry, o.options, lang), tone: "warn" });
        setPhase("asking");
        return;
      }
      case "proposal_created": {
        onFocus(proposalFocus(o.proposal, r));
        currentReview.current = r;
        setCurrent(o.proposal);
        setDirect(false);
        tell({ text: `${workingOn(o.proposal, r, lang)} ${CONFIRM_FIRST[lang]}`, tone: "working" });
        setWaiting(o);
        setPhase("confirming");
        return;
      }
      case "clarification_required": {
        const choose = Boolean(o.clarificationId && o.candidates.length > 0);
        const what = o.slot === "product" ? (lang === "hinglish" ? "products" : "product") : lang === "hinglish" ? "retailers" : "retailer";
        const whatOne = o.slot === "product" ? "product" : "retailer";
        const words =
          lang === "hinglish"
            ? o.reason === "ambiguous" && choose
              ? say_.ambiguous(o.query, what)
              : say_.notFound(o.query, whatOne)
            : `${o.understood ? `I understood: ${o.understood}. ` : ""}${o.message}${choose ? " Which one did you mean?" : " Please say it again with the exact name."}`;
        tell({ text: words, tone: "warn", detail: lang === "hinglish" ? o.message : null });
        if (choose) {
          setWaiting(o);
          setPhase("choosing");
        } else {
          setPhase("notice");
        }
        return;
      }
      case "answer": {
        const items = o.items.map((i) => ({
          message: itemText(i, r, lang),
          target: i.groupId || i.rowId ? { groupId: i.groupId ?? (i.rowId ? (r.rows.find((row) => row.id === i.rowId)?.groupId ?? null) : null), rowId: i.rowId, field: i.field } : undefined,
        }));
        let text = o.message;
        if (o.query === "missing_info") text = items.length === 0 ? say_.nothingMissing : `${say_.checkingMissing} ${say_.foundMissing(items.length)}`;
        else if (o.query === "populate") {
          const counts = (o.table ?? []).filter((t) => t.lines.length > 0 && !/needs review/i.test(t.retailer)).map((t) => `${t.retailer} (${t.lines.length})`).join(", ");
          text = say_.placed(counts, items.length);
        } else if (o.query === "summary") text = o.table?.length ? say_.summary : o.message;
        else if (o.query === "quantities_by_retailer") text = say_.byRetailer;
        else if (o.query === "needs_review") text = say_.needsReview(items.length);
        onAttention(items.flatMap((i) => (i.target ? [i.target] : [])));
        tell({ text, items, table: o.table, tone: items.length > 0 ? "warn" : o.query === "populate" ? "ok" : undefined });
        setPhase("info");
        return;
      }
      case "approval_requested":
        tell({ text: lang === "hinglish" ? say_.approval : `${o.message} ${say_.approval}`, tone: "warn", detail: lang === "hinglish" ? o.message : null });
        setPhase("notice");
        return;
      case "navigate":
        tell({ text: say_.navigate });
        setPhase("ready");
        onNavigate(o.to, o.retailer);
        return;
      case "read_offered":
        tell({ text: say_.notRead(o.documentName), tone: "warn" });
        setPhase("notice");
        return;
      case "unsupported": {
        const { text, detail } = refusal(o.reason, lang);
        tell({ text, tone: "warn", detail });
        setPhase("notice");
      }
    }
  }

  /** An error is said and shown; Retry sends the same recording or command again when that can help. */
  function failed(e: unknown, again: () => void) {
    const err = e as ApiError;
    tell({ text: say_.error(errorText(err)), tone: "error" });
    setRetry(() => (TRANSIENT.has(err.code) ? again : () => void startListening()));
    setPhase("error");
  }

  async function startListening() {
    if (recorder.current) return;
    stopSpeaking(); // the employee may speak over a reply
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setAsked(null);
    setRetry(null);
    setHeard(null);
    setReply(null);
    setLevels([]);
    vad.current = { started: Date.now(), spoke: false, quietSince: null };
    try {
      recorder.current = await startRecording(() => void stopRef.current(), (level) => {
        setLevels((l) => [...l.slice(1 - WAVE_BARS), level]);
        const v = vad.current;
        const now = Date.now();
        if (level > SPEECH) {
          v.spoke = true;
          v.quietSince = null;
        } else if (v.spoke && level < QUIET) {
          v.quietSince ??= now;
          if (now - v.quietSince > QUIET_MS) void stopRef.current();
        }
        if (!v.spoke && now - v.started > NOTHING_HEARD_MS) void stopRef.current();
      });
      setPhase("listening");
    } catch (e) {
      tell({ text: say_.micFailed(noTyping(startFailureMessage(e))), tone: "error", detail: say_.micHelp });
      setRetry(() => () => void startListening());
      setPhase("error");
    }
  }

  function discard() {
    recorder.current?.cancel();
    recorder.current = null;
    setLevels([]);
    setPhase("ready");
    tell({ text: say_.discarded });
  }

  async function stopListening() {
    const rec = recorder.current;
    if (!rec) return;
    recorder.current = null;
    setLevels([]);
    setPhase("transcribing");
    let audio: Uint8Array;
    try {
      audio = await rec.stop();
    } catch (e) {
      // Too short or silent: nothing was sent.
      tell({ text: say_.error(noTyping((e as Error).message)), tone: "error" });
      setRetry(() => () => void startListening());
      setPhase("error");
      return;
    }
    await sendRecording(audio, newRequestId());
  }
  const stopRef = useRef(stopListening);
  stopRef.current = stopListening;

  /** The same requestId on a retry: the server replays the first answer instead of transcribing again. */
  async function sendRecording(audio: Uint8Array, requestId: string) {
    setPhase("transcribing");
    let transcription: Transcription;
    try {
      transcription = await transcribe(audio, requestId);
    } catch (e) {
      failed(e, () => void sendRecording(audio, requestId));
      return;
    }
    const words = transcription.transcript?.trim();
    if (!words) {
      tell({ text: say_.heardNothing, tone: "warn" });
      setPhase("notice");
      return;
    }
    setHeard(words);
    await understand(transcription.id, newRequestId());
  }

  async function understand(transcriptionId: string, requestId: string) {
    setPhase("thinking");
    try {
      respond(await interpret(transcriptionId, requestId, { carry: carry.current }));
    } catch (e) {
      failed(e, () => void understand(transcriptionId, requestId));
    }
  }

  async function onDecide(proposal: Proposal, confirm: boolean, confirmedValue?: string) {
    setPhase("applying");
    const before = reviewRef.current; // names a removed or moved line after the change
    try {
      const applied = (await decide(proposal, confirm, confirmedValue)) ?? proposal;
      setWaiting(null);
      if (confirm) {
        setCurrent(applied);
        tell({ text: doneText(applied, before, lang), tone: "ok" });
        setPhase("done");
      } else {
        onFocus(null);
        setCurrent(null);
        tell({ text: say_.declined });
        setPhase("notice");
      }
    } catch (e) {
      const err = e as ApiError;
      tell({ text: say_.error(errorText(err)), tone: "error" });
      if (RELOAD_CODES.has(err.code)) {
        setWaiting(null);
        onFocus(null);
        setRetry(() => () => void startListening());
        setPhase("error");
      } else setPhase("confirming"); // the card stays, so the same decision can be sent again
    }
  }

  /** A command without a recording: a number chosen on screen, or "undo" (D-079). */
  async function sendCommand(text: string, extra?: { carry?: Carry; chosenValue?: string }) {
    if (!command) return;
    stopSpeaking();
    setAsked(null);
    setRetry(null);
    setPhase("thinking");
    try {
      respond(await command(text, extra));
    } catch (e) {
      failed(e, () => void sendCommand(text, extra));
    }
  }

  async function choose(clarificationId: string, candidateId: string) {
    setWaiting(null);
    setPhase("thinking");
    try {
      respond(await resolveClarification(clarificationId, candidateId));
    } catch (e) {
      failed(e, () => void startListening());
    }
  }

  async function cancelQuestion(clarificationId: string) {
    setWaiting(null);
    try {
      await cancelClarification(clarificationId);
    } catch {
      // Unanswered questions expire on their own; nothing was changed either way.
    }
    tell({ text: say_.droppedQuestion });
    setPhase("notice");
  }

  // A proposal the server closed (expired, or the document changed) can never be applied.
  const shownId = waiting?.status === "proposal_created" ? waiting.proposal.id : null;
  const closedKey = closedProposalIds.join(",");
  useEffect(() => {
    if (!shownId || !closedKey.split(",").includes(shownId)) return;
    setWaiting(null);
    onFocus(null);
    tell({ text: say_.expired, tone: "warn" });
    setPhase("notice");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownId, closedKey]);

  // Opening the Voice Assistant starts listening (the browser asks for the microphone first). After a fresh page load
  // the browser allows recording only after a tap, so the screen then waits on the microphone button.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoListen || autoStarted.current || disabled || !voiceEnabled) return;
    autoStarted.current = true;
    const activation = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
    if (activation && !activation.hasBeenActive) return;
    void startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoListen, disabled, voiceEnabled]);

  const words = PHASE_WORDS[lang];
  const listening = phase === "listening";
  const processing = phase === "transcribing" || phase === "thinking" || phase === "applying";
  const decisionOpen = phase === "confirming" || phase === "choosing";
  const micUsable = voiceEnabled && !disabled && !processing && !decisionOpen;
  const title = !voiceEnabled ? words.notice : speaking && !listening && !processing ? words.speaking : words[phase];
  const canSpeak = Boolean(speak) || browserVoice;
  const level = levels.length ? levels[levels.length - 1] : 0;
  const crumbs = current && (decisionOpen || phase === "applying" || phase === "done") ? focusLabel(current, currentReview.current ?? review, lang) : [];
  const step = (label: string, state: "done" | "active" | "todo") => (
    <li className={`vf-step ${state}`}>
      <span className="vf-step-mark" aria-hidden="true">{state === "done" ? "✓" : ""}</span>
      {label}
      <span className="visually-hidden">{state === "done" ? " ✓" : state === "active" ? " …" : ""}</span>
    </li>
  );
  return (
    <section className={`vf vf-${phase}${speaking ? " is-speaking" : ""}`} aria-labelledby="voice-h" lang={lang === "hinglish" ? "hi-Latn" : "en"}>
      <header className="vf-head">
        <h2 id="voice-h">Voice Assistant</h2>
        <span className="vf-lang" role="group" aria-label="Language">
          <button type="button" className={`chip${lang === "hinglish" ? " on" : ""}`} aria-pressed={lang === "hinglish"} onClick={() => setLang("hinglish")}>Hinglish</button>
          <button type="button" className={`chip${lang === "english" ? " on" : ""}`} aria-pressed={lang === "english"} onClick={() => setLang("english")}>English</button>
        </span>
        {canSpeak && (
          <button
            type="button"
            className="btn vf-mute"
            aria-pressed={muted}
            aria-label={muted ? say_.unmute : say_.mute}
            title={muted ? say_.unmute : say_.mute}
            onClick={() => {
              if (!muted) stopSpeaking();
              setMuted(!muted);
              save(MUTE_KEY, muted ? "0" : "1");
            }}
          >
            {muted ? "🔇" : "🔊"}
          </button>
        )}
      </header>

      <p className="vf-title" role="status" aria-live="polite">
        {title}
        {listening && <span className="vf-time"> {seconds}s / {MAX_RECORDING_MS / 1000}s</span>}
      </p>

      <div className="vf-stage">
        <div className="vf-orb-wrap">
          <span className="vf-halo" aria-hidden="true" style={listening ? { transform: `scale(${1 + Math.min(level * 9, 0.9)})` } : undefined} />
          <button
            type="button"
            className="vf-orb"
            disabled={listening ? false : !micUsable}
            aria-label={listening ? say_.stop : say_.speak}
            onClick={() => void (listening ? stopListening() : startListening())}
          >
            {phase === "done" ? (
              <svg className="vf-check" viewBox="0 0 52 52" aria-hidden="true"><path d="M14 27 l8 8 l16 -18" /></svg>
            ) : processing ? (
              <span className="vf-spinner" aria-hidden="true" />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src="/figma/micro.png" alt="" width={36} height={36} />
            )}
          </button>
        </div>
        {listening && (
          <div className="vf-wave" aria-hidden="true">
            {Array.from({ length: WAVE_BARS }, (_, i) => {
              const v = levels[levels.length - WAVE_BARS + i] ?? 0;
              return <i key={i} style={{ height: `${Math.max(4, Math.min(48, v * 600))}px` }} />;
            })}
          </div>
        )}
        <div className="vf-controls">
          {listening && (
            <>
              <button type="button" className="btn primary" onClick={() => void stopListening()}>{say_.stop}</button>
              <button type="button" className="btn" onClick={discard}>{say_.discard}</button>
            </>
          )}
          {speaking && !listening && <button type="button" className="btn" onClick={stopSpeaking}>{say_.stopSpeaking}</button>}
          {phase === "error" && retry && (
            <button type="button" className="btn primary" disabled={disabled} onClick={() => retry()}>{say_.retry}</button>
          )}
          {lastApplied && command && !listening && !processing && !decisionOpen && phase !== "asking" && (
            <button type="button" className="btn" disabled={disabled} onClick={() => void sendCommand("undo")}>{say_.undo}</button>
          )}
          {!listening && micUsable && phase !== "error" && <span className="small muted">{say_.tapToSpeak}</span>}
        </div>
      </div>

      {!voiceEnabled && <p className="vf-reply warn">{say_.voiceOff}</p>}

      {heard && (
        <p className="vf-heard">
          <span className="vf-heard-label">{say_.youSaid}:</span> “{heard}”
        </p>
      )}

      {crumbs.length > 0 && (
        <p className="vf-crumbs" aria-label="Working on">
          {crumbs.map((c, i) => (
            <span key={i}>{c}</span>
          ))}
        </p>
      )}

      {current && (decisionOpen || phase === "applying" || phase === "done") && waiting?.status !== "clarification_required" && (
        <ol className="vf-steps" aria-label="Progress">
          {current.via === "voice" && step(say_.steps.heard, "done")}
          {step(say_.steps.understood, "done")}
          {step(say_.steps.found, "done")}
          {!direct && step(say_.steps.confirm, phase === "confirming" ? "active" : "done")}
          {step(say_.steps.saved, phase === "done" ? "done" : phase === "applying" ? "active" : "todo")}
        </ol>
      )}

      {reply && (
        <div className={`vf-reply${reply.tone ? ` ${reply.tone}` : ""}`}>
          <p>{reply.text}</p>
          {reply.detail && <p className="vf-detail" lang="en">{reply.detail}</p>}
          {reply.items && reply.items.length > 0 && (
            <ul className="vf-items">
              {reply.items.map((it, i) => (
                <li key={i}>
                  {it.target ? (
                    <button type="button" className="btn link" onClick={() => onFocus(it.target!)}>{it.message}</button>
                  ) : (
                    it.message
                  )}
                </li>
              ))}
            </ul>
          )}
          {reply.table?.map((t, i) => (
            <table key={i} className="grid answer-table" aria-label={t.retailer}>
              <caption>{t.retailer}</caption>
              <tbody>
                {t.lines.map((l, j) => (
                  <tr key={j}>
                    <td>{l.product}</td>
                    <td className="num">{l.quantity}</td>
                    <td>{l.unit}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </div>
      )}

      {!reply && phase === "ready" && voiceEnabled && (
        <div className="vf-intro">
          <p>{greeting(opening.current.review, opening.current.issues, lang)}</p>
          <p className="small muted">{say_.sayLike}</p>
          <ul className="vf-examples">
            {EXAMPLES[lang].map((s) => (
              <li key={s}>“{s}”</li>
            ))}
          </ul>
        </div>
      )}

      {waiting?.status === "proposal_created" && (
        <div className="vf-confirm">
          <ProposalCard
            key={waiting.proposal.id}
            proposal={waiting.proposal}
            busy={phase === "applying" || disabled}
            label={`Confirm: ${waiting.proposal.preview.summary}`}
            showTranscript={false}
            lang={lang}
            question={confirmQuestion(waiting.proposal, review, lang)}
            confirmText={confirmLabel(waiting.proposal, lang)}
            numberPad
            onDecide={(c, v) => void onDecide(waiting.proposal, c, v)}
          />
        </div>
      )}
      {waiting?.status === "clarification_required" && waiting.clarificationId && (
        <div className="vf-confirm">
          <div className="actions" role="group" aria-label="Choose one">
            {waiting.candidates.map((c) => (
              <button key={c.id} className="btn" disabled={disabled} onClick={() => void choose(waiting.clarificationId!, c.id)}>
                {c.label}
              </button>
            ))}
            <button className="btn link" disabled={disabled} onClick={() => void cancelQuestion(waiting.clarificationId!)}>
              {say_.noneOfThese}
            </button>
          </div>
          <p className="small muted">{say_.chooseHint}</p>
        </div>
      )}
      {phase === "asking" && asked?.options && asked.options.length > 0 && (
        <div className="vf-confirm">
          <div className="actions vf-numbers" role="group" aria-label="Choose the number">
            {asked.options.map((v) => (
              <button key={v} type="button" className="btn key" disabled={disabled || !command} onClick={() => void sendCommand(v, { carry: asked.carry, chosenValue: v })}>
                {v}
              </button>
            ))}
          </div>
          <p className="small muted">{say_.orSay}</p>
        </div>
      )}
      {decisionOpen && <p className="small muted">{say_.confirmFirst}</p>}
      <p className="small muted vf-hint">{say_.hint}</p>
    </section>
  );
}
