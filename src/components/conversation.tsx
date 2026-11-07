"use client";

import { useEffect, useRef, useState } from "react";
import type { Proposal, Transcription } from "@/domain/actions";
import type { Issue, ReviewState } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import type { ReplyLanguage } from "@/server/voice/language";
import type { NavigationTarget } from "@/server/voice/ports";
import type { Reply as ServerReply } from "@/server/voice/replies";
import type { Carry } from "@/server/voice/understand";
import { newRequestId, type ApiError } from "./api";
import { ProposalCard } from "./assistant";
import { ChoiceDialog } from "./choice-dialog";
import {
  CONFIRM_FIRST,
  BROWSER_VOICE_LANG,
  HTML_LANG,
  SPEECH_NOTES,
  appliedText,
  askText,
  errorDetailShown,
  phaseWordsIn,
  sayIn,
  screenLang,
  confirmLabel,
  confirmQuestion,
  doneText,
  focusLabel,
  itemText,
  proposalFocus,
  refusal,
  workingOn,
  type FocusTarget,
  type Lang,
  type VoiceState,
} from "./conversation-text";
import { ListeningButton } from "./listening-button";
import { ENDPOINT_DEFAULTS, Endpointer, type EndpointConfig, type EndpointStatus } from "./endpointer";
import { MAX_RECORDING_MS, startFailureMessage, startMicRecording, type Recorder, type StartRecording } from "./voice-assistant";
import { browserMicrophone, useMicrophonePermission, type MicrophoneAccess } from "./microphone-permission";
import { voiceLabel, voiceScene, type VoiceScene } from "./voice-scene";
import { RELOAD_CODES, recoveryHint } from "./workflow";

/**
 * The voice assistant over the retailer tables (D-075, D-078, D-090). There is no text box and no chat log: the employee
 * clicks Listening, speaks, and the state is shown on the tables themselves (`voiceScene`). This component is still the
 * one state machine for the whole path (D-021): a recording transcribed on the server (Gnani) → the command interpreter
 * → validated → audited. A complete, clearly heard change of a value, an addition or an undo is applied at once and can
 * be undone (D-079); a missing or unclear part is asked about (one question; a doubtful number as choices); removing or
 * moving a line is confirmed with one tap. Nothing is ever typed, and it never approves orders.
 * It answers in the language of the command (D-082): the server detects it and words the reply, which is shown and
 * read aloud in that language by the speech service (Gnani) or, when none is configured or it fails, by the browser's
 * own voice — and the screen says so. The toggle keeps Auto or fixes one language. Words the server does not give (the
 * screen itself, recording problems) come from conversation-text.ts.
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
  /** Said aloud instead of `text`, when the server gave a shorter line (D-094). */
  spoken?: string;
  tone?: Tone;
  /** The server's exact words when the reply is a translation that leaves something out. */
  detail?: string | null;
  items?: Item[];
  table?: Answer["table"];
  /** The language it is in, when the server worded it (D-082). */
  language?: ReplyLanguage;
}
/** The conversation's language, sent with each request; the server still detects each command afresh (D-082). */
export type LanguageExtra = { lastLanguage?: ReplyLanguage };
/** The language of the words just transcribed: a problem before the server's reply is still said in it. */
export type HeardLanguage = { language: ReplyLanguage; confidence: "high" | "medium" | "low" };

/** An outcome still waiting for the employee: a change to confirm, or a question with choices. */
type Waiting = Extract<ActionOutcome, { status: "proposal_created" }> | Extract<ActionOutcome, { status: "clarification_required" }>;

const errorText = (e: ApiError) => [e.message, recoveryHint(e.code)].filter(Boolean).join(" ");
/** Failures worth sending the same recording or transcription again for; anything else asks the employee to speak again. */
const TRANSIENT = new Set(["NETWORK", "SPEECH_FAILED", "RATE_LIMITED", "INTERNAL", "SERVICE_UNAVAILABLE"]);
/** The shared microphone messages offer typing instead, which this screen does not have. */
const noTyping = (message: string) => message.replace(/,? or type the command instead/i, "").replace(/\s*Type the command instead\./i, "");
const MUTE_KEY = "assistant-muted";
/** Listening for the answer to two choices (D-096): one short phrase, so it ends soon after it, and it gives up sooner. */
const ANSWER_ENDPOINT: Partial<EndpointConfig> = { endOfSpeechMs: 1400, noSpeechTimeoutMs: 7000, maxRecordingMs: 10000 };
const MAX_ANSWER_TRIES = 2;
/** How long the saved change stays on screen at least: `voice-reveal` in globals.css. */
const DONE_MS = 5000;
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
  onScene,
  microphone = browserMicrophone,
  endpoint,
  doneMs = DONE_MS,
  inline = false,
}: {
  review: ReviewState;
  issues: Issue[];
  disabled: boolean;
  /** A recording → POST /api/voice/transcriptions (refused when speech is off). */
  /** `prefix`: the words of earlier parts of the same command; the answer says whether all of it is complete (D-081). */
  transcribe: (audio: Uint8Array, requestId?: string, prefix?: string) => Promise<Transcription & { complete?: boolean | null; heardLanguage?: HeardLanguage }>;
  /** A transcription → POST /api/batches/:id/commands { transcriptionId }. */
  interpret: (transcriptionId: string | string[], requestId?: string, extra?: { carry?: Carry; offered?: string[] } & LanguageExtra) => Promise<ActionOutcome>;
  /** A command without a recording (D-079): a number chosen on screen, or "undo"; same server path, applied when clear. */
  command?: (text: string, extra?: { carry?: Carry; chosenValue?: string; requestId?: string } & LanguageExtra) => Promise<ActionOutcome>;
  /** Confirms or rejects on the server; resolves with the proposal actually applied (a corrected number) and the reply. */
  decide: (proposal: Proposal, confirm: boolean, confirmedValue?: string, language?: LanguageExtra) => Promise<(Proposal & { reply?: ServerReply }) | void>;
  resolveClarification: (clarificationId: string, candidateId: string, language?: LanguageExtra) => Promise<ActionOutcome>;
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
  /** Reply text, in its language → audio from the speech service (POST /api/voice/speech); `fallback`: not that language's voice. */
  speak?: (text: string, language?: ReplyLanguage) => Promise<Blob | { audio: Blob; fallback?: boolean } | null>;
  /** The browser's own voice (speechSynthesis), used when the service is off or fails. */
  browserVoice?: boolean;
  /** The screen's language until the first reply, when nothing is fixed with the toggle. */
  initialLang?: Lang;
  /** Tells the page the conversation's language, so the tables' notes match it. */
  onLangChange?: (lang: Lang) => void;
  /** False when speech recognition is off on this installation: the microphone cannot be used. */
  voiceEnabled?: boolean;
  /** Start listening as soon as the screen opens (the browser asks for the microphone first). */
  /** The browser's microphone permission (D-092); replaceable in tests. */
  microphone?: MicrophoneAccess;
  /** What the tables should show of this state (D-090). */
  onScene?: (scene: VoiceScene) => void;
  /** End-of-speech thresholds (D-080); the defaults keep natural pauses of 2–5 s open. */
  endpoint?: Partial<EndpointConfig>;
  /** How long a saved change stays on screen at least. */
  doneMs?: number;
  /** Inside another section (Retailers, D-097): the button sits there until the agent is at work, then docks as usual. */
  inline?: boolean;
}) {
  /** The language of the latest reply: what a command with no language signal ("Colgate 32") keeps. */
  const [lastReply, setLastReply] = useState<ReplyLanguage | null>(null);
  const lastLanguage = useRef<ReplyLanguage | null>(null);
  const replyLang: ReplyLanguage = lastReply ?? (initialLang === "english" ? "en" : "hinglish");
  const lang: Lang = screenLang(replyLang);
  useEffect(() => onLangChange?.(lang), [lang, onLangChange]);
  const say_ = sayIn(replyLang);
  /** Why the reply was not spoken in its language's voice, if it was not. */
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  /** The greeting describes the document as it was read; it follows the language toggle. */
  const [phase, setPhase] = useState<VoiceState>("ready");
  const mic = useMicrophonePermission(microphone);
  const micProblem = useRef(false);
  // Allowed in the browser's own settings after a refusal: the message has done its job.
  useEffect(() => {
    if (mic.state !== "granted" || !micProblem.current) return;
    micProblem.current = false;
    stopSpeaking();
    setVoiceNote(null);
    setReply(null);
    setPhase("ready");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a change of permission clears the message
  }, [mic.state]);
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
  const [asked, setAsked] = useState<{ options?: string[]; carry: Carry; chooseQuantity?: boolean; quantityFor?: string } | null>(null);
  /** Why the two choices are still open: an answer that settled nothing, or a save that failed (D-096). */
  const [quantityError, setQuantityError] = useState<string | null>(null);
  /** The answer being worked on; while set, nothing else can be chosen. */
  const [chosenAnswer, setChosenAnswer] = useState<string | null>(null);
  const choosing = useRef(false);
  /** One request id per number per question: trying again after a lost answer cannot save twice. */
  const choiceIds = useRef(new Map<string, string>());
  /** Listening for the answer is offered this many times by itself, so the microphone does not stay open. */
  const answerTries = useRef(0);
  const [listenAfterSpeech, setListenAfterSpeech] = useState(0);
  // The dialog stays through recording and transcribing an answer: those are part of answering it.
  const answering = phase === "listening" || phase === "transcribing" || phase === "thinking";
  const quantityOpen = (phase === "asking" || answering) && Boolean(asked?.chooseQuantity) && Boolean(command);
  const quantityOpenRef = useRef(quantityOpen);
  quantityOpenRef.current = quantityOpen;
  // Which line, on Retailers (D-098): the same dialog, for as long as the server's question stands.
  const lineQuestion = inline && phase === "choosing" && waiting?.status === "clarification_required" && waiting.slot === "product" && waiting.clarificationId && waiting.candidates.length >= 2 ? waiting : null;
  const lineOpenRef = useRef(false);
  lineOpenRef.current = Boolean(lineQuestion);
  const dialogOpen = quantityOpen || Boolean(lineQuestion);
  /** What the conversation is about (the server's names), sent with the next command so it can leave parts out. */
  const carry = useRef<Carry | undefined>(undefined);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The document as it was when that change was proposed, so a removed or moved line can still be named. */
  const currentReview = useRef<ReviewState | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(() => saved(MUTE_KEY) === "1");
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const recorder = useRef<Recorder | null>(null);
  /** Decides when a spoken command has ended (D-080): one per recording. */
  const endpointer = useRef<Endpointer | null>(null);
  /** The parts of the current command already transcribed, in order (D-081). */
  const pieces = useRef<{ id: string; text: string }[]>([]);
  /** A part being transcribed and checked; at most one at a time. */
  const inflight = useRef<Promise<boolean> | null>(null);
  /** Which recording a part belongs to: a discarded or failed recording's late parts are dropped. */
  const listenGen = useRef(0);
  /** The words so far are a complete command: finish once the quiet after the last word is long enough (D-081). */
  const finishWhenQuiet = useRef(false);
  /** While listening: a part is being checked, or the check said the sentence goes on. */
  const [checking, setChecking] = useState<"checking" | "go_on" | null>(null);
  const [listen, setListen] = useState<EndpointStatus | null>(null);
  const reviewRef = useRef(review);
  reviewRef.current = review;
  /** Replies are read one after another, never over each other; a new generation drops what is still queued. */
  const speechQueue = useRef<Promise<void>>(Promise.resolve());
  const speechGen = useRef(0);
  const player = useRef<{ audio: HTMLAudioElement | null; done: () => void } | null>(null);

  const noteLanguage = (l: ReplyLanguage) => {
    lastLanguage.current = l;
    setLastReply(l);
  };
  /** Words with a clear language are the conversation's language from now on, unless one is fixed with the toggle. */
  const noteHeard = (heard?: HeardLanguage) => {
    if (heard && heard.confidence !== "low") noteLanguage(heard.language);
  };
  const languageExtra = (): LanguageExtra | undefined => {
    return lastLanguage.current ? { lastLanguage: lastLanguage.current } : undefined;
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
  // The success screen returns to ready by itself, as soon as the reply has been said and the table's reveal has played.
  const doneSince = useRef(0);
  useEffect(() => {
    if (phase !== "done") return;
    doneSince.current = Date.now();
  }, [phase]);
  useEffect(() => {
    if (phase !== "done" || speaking) return;
    const t = setTimeout(() => setPhase((p) => (p === "done" ? "ready" : p)), Math.max(0, doneMs - (Date.now() - doneSince.current)));
    return () => clearTimeout(t);
  }, [phase, speaking, doneMs]);

  /** Reads one reply aloud in its language: the speech service first, the browser's voice if it is off or fails. */
  function readAloud(words: string, language?: ReplyLanguage) {
    if (mutedRef.current || !words) return;
    const gen = speechGen.current;
    speechQueue.current = speechQueue.current.then(async () => {
      if (gen !== speechGen.current) return;
      setSpeaking(true);
      try {
        const answer = speak ? await (language ? speak(words, language) : speak(words)).catch(() => null) : null;
        if (gen !== speechGen.current) return;
        const audio = answer instanceof Blob ? answer : (answer?.audio ?? null);
        const notes = SPEECH_NOTES[language ?? replyLang];
        if (answer && !(answer instanceof Blob) && answer.fallback) setVoiceNote(notes.fallback);
        else if (!audio && speak) setVoiceNote(browserVoice ? notes.browser : notes.textOnly);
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
            u.lang = BROWSER_VOICE_LANG[language ?? replyLang];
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
    setVoiceNote(null);
    readAloud(r.spoken ?? r.text, r.language ?? lastLanguage.current ?? undefined);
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
    setQuantityError(null);
    const r = reviewRef.current;
    // The server's reply, in the language of this command (D-082); the words below are for a server without one.
    const server = o.reply;
    if (server) noteLanguage(server.language);
    const language = server?.language;
    const lang = screenLang(language ?? replyLang);
    const say_ = sayIn(language ?? replyLang);
    if ("carry" in o && o.carry) carry.current = o.carry;
    switch (o.status) {
      case "applied": {
        // Applied at once: say what is being done, show the change saved in the table, then say it is done.
        onFocus(proposalFocus(o.proposal, r));
        currentReview.current = r;
        setCurrent(o.proposal);
        setDirect(true);
        setWaiting(null); // an answered question that saved its change (D-099)
        setLastApplied(o.proposal);
        // The server has already saved it: there is nothing left to wait for, so nothing pretends to.
        if (doneTimer.current) clearTimeout(doneTimer.current);
        tell({ text: server?.text ?? appliedText(o.proposal, r, lang), spoken: server?.spoken, tone: "ok", language });
        setPhase("done");
        return;
      }
      case "ask": {
        setAsked({ options: o.options, carry: o.carry, chooseQuantity: o.chooseQuantity, quantityFor: o.quantityFor });
        if (o.notOffered) setQuantityError(server?.text ?? say_.quantity.notHeard);
        else {
          choiceIds.current.clear();
          answerTries.current = 0;
        }
        tell({ text: server?.text ?? askText(o.missing, o.message, o.carry, o.options, lang), spoken: server?.spoken, tone: "warn", language });
        setPhase("asking");
        // Once the question has been said the answer can be spoken, without a click (D-096): only after that, never over it.
        if (o.chooseQuantity) void speechQueue.current.then(() => setListenAfterSpeech((n) => n + 1));
        return;
      }
      case "proposal_created": {
        onFocus(proposalFocus(o.proposal, r));
        currentReview.current = r;
        setCurrent(o.proposal);
        setDirect(false);
        tell({ text: server?.text ?? `${workingOn(o.proposal, r, lang)} ${CONFIRM_FIRST[lang]}`, spoken: server?.spoken, tone: "working", language });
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
        tell({ text: server?.text ?? words, tone: "warn", detail: lang === "hinglish" ? o.message : null, language });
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
        tell({ text: server?.text ?? text, items, table: o.table, tone: items.length > 0 ? "warn" : o.query === "populate" ? "ok" : undefined, language });
        setPhase("info");
        return;
      }
      case "approval_requested":
        tell({ text: server?.text ?? (lang === "hinglish" ? say_.approval : `${o.message} ${say_.approval}`), tone: "warn", detail: lang === "hinglish" ? o.message : null, language });
        setPhase("notice");
        return;
      case "navigate":
        tell({ text: server?.text ?? say_.navigate, language });
        setPhase("ready");
        onNavigate(o.to, o.retailer);
        return;
      case "read_offered":
        tell({ text: say_.notRead(o.documentName), tone: "warn" });
        setPhase("notice");
        return;
      case "unsupported": {
        const { text, detail } = refusal(o.reason, lang);
        tell({ text: server?.text ?? text, tone: "warn", detail, language });
        setPhase("notice");
      }
    }
  }

  /** A failure in the conversation's language; the server's exact words stay as a detail where it is translated. */
  const errorReply = (err: ApiError): Reply => {
    const l = lastLanguage.current ?? replyLang; // this render may predate the words just heard
    return { text: sayIn(l).error(errorText(err)), tone: "error", detail: errorDetailShown(l) ? errorText(err) : null };
  };

  /** An error is said and shown; Retry sends the same recording or command again when that can help. */
  function failed(e: unknown, again: () => void) {
    if (quantityOpenRef.current) return backToChoices(say_.quantity.notHeard);
    const err = e as ApiError;
    tell(errorReply(err));
    setRetry(() => (TRANSIENT.has(err.code) ? again : () => void startListening()));
    setPhase("error");
  }

  /** Set before the first await: the microphone takes a moment to open, and a second click must not open another. */
  const opening = useRef(false);
  async function startListening() {
    if (recorder.current || opening.current || lineOpenRef.current) return; // nothing starts behind a question
    opening.current = true;
    // Answering the two choices (D-096): the question stays, and a short answer needs neither the long pause nor checking.
    const answer = quantityOpenRef.current;
    stopSpeaking(); // the employee may speak over a reply
    if (doneTimer.current) clearTimeout(doneTimer.current);
    if (!answer) {
      setAsked(null);
      setHeard(null);
      setReply(null);
    }
    setQuantityError(null);
    setRetry(null);
    setVoiceNote(null);
    setListen(null);
    setChecking(null);
    pieces.current = [];
    listenGen.current++;
    finishWhenQuiet.current = false;
    const ep = new Endpointer(answer ? { ...endpoint, ...ANSWER_ENDPOINT } : endpoint);
    endpointer.current = ep;
    try {
      recorder.current = await startRecording(
        () => void stopRef.current(),
        (level, atMs) => {
          const st = ep.push(level, atMs);
          setListen(st);
          // A safeguard or the long pause (D-080) ends listening; a short quiet only sends the words so far to be
          // checked, while listening goes on (D-081).
          if (st.decision) void stopRef.current();
          else if (finishWhenQuiet.current) {
            // Complete — but the person went on: keep listening; quiet long enough: done.
            if (ep.speechSinceCut) finishWhenQuiet.current = false;
            else if (st.pauseMs >= ep.config.confirmQuietMs) void stopRef.current();
          } else if (st.segmentReady && !inflight.current && !answer) void sendPartRef.current();
        },
        () => void interruptedRef.current(),
      );
      setPhase("listening");
    } catch (e) {
      if (answer) {
        answerTries.current = MAX_ANSWER_TRIES;
        return backToChoices(say_.quantity.notHeard);
      }
      tell({ text: say_.micFailed(noTyping(startFailureMessage(e))), tone: "error", detail: say_.micHelp });
      setRetry(() => () => void startListening());
      setPhase("error");
      void mic.refresh(); // it may have been taken away since the page opened
    } finally {
      opening.current = false;
    }
  }

  /** Says why the microphone cannot be used; cleared by itself when the browser allows it. */
  function micRefused(text: string, detail?: string) {
    micProblem.current = true;
    tell({ text, tone: "error", detail: detail ?? null });
    setRetry(null);
    setPhase("error");
  }

  /**
   * The button before permission (D-094): the browser's own prompt, and on a yes recording starts with no second click.
   * "Listening..." still comes only from `startListening`, once a microphone stream is really open.
   */
  const askingMic = useRef(false);
  const [askingNow, setAskingNow] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function askForMicrophone() {
    if (askingMic.current || opening.current || recorder.current) return; // the prompt is open: a second click does nothing
    if (mic.state === "denied") return micRefused(say_.micRequired, say_.micHelp); // the browser would refuse without asking
    askingMic.current = true;
    setAskingNow(true);
    micProblem.current = false;
    try {
      const error = await mic.request();
      if (!mounted.current) return; // left the page while the prompt was open: nothing may start recording
      if (!error) return await startListening();
      const name = (error as { name?: string }).name;
      if (name === "NotAllowedError" || name === "SecurityError") micRefused(say_.micRequired, say_.micHelp);
      else micRefused(say_.micFailed(noTyping(startFailureMessage(error))));
    } finally {
      askingMic.current = false;
      if (mounted.current) setAskingNow(false);
    }
  }

  function discard() {
    recorder.current?.cancel();
    recorder.current = null;
    endpointer.current = null;
    pieces.current = [];
    listenGen.current++;
    setChecking(null);
    setPhase("ready");
    tell({ text: say_.discarded });
  }

  /**
   * The person went quiet for a moment (D-081): the words not yet sent are sent — once — to be transcribed and checked,
   * while the microphone stays open. If, with the earlier parts, they make a complete command and the person has not
   * gone on, listening ends and the command is interpreted at once. Otherwise listening simply continues: an
   * unfinished sentence is never interpreted.
   */
  function sendPart() {
    const rec = recorder.current;
    const ep = endpointer.current;
    if (!rec?.snapshot || !ep || inflight.current) return;
    const cut = ep.cutSegment();
    if (!cut) return;
    setChecking("checking");
    const gen = listenGen.current;
    const job = (async (): Promise<boolean> => {
      let audio: Uint8Array;
      try {
        audio = await rec.snapshot!(cut);
      } catch {
        return false; // too short to be words: nothing sent, listening goes on
      }
      const prefix = pieces.current.map((x) => x.text).join(" ");
      let t: Transcription & { complete?: boolean | null; heardLanguage?: HeardLanguage };
      try {
        t = await transcribe(audio, newRequestId(), prefix || undefined);
      } catch (e) {
        if (gen !== listenGen.current) return false;
        abandonListening();
        failed(e, () => void startListening());
        return false;
      }
      if (gen !== listenGen.current) return false; // that recording was discarded
      const words = t.transcript?.trim();
      if (words) pieces.current.push({ id: t.id, text: words });
      noteHeard(t.heardLanguage);
      setHeard(pieces.current.map((x) => x.text).join(" ") || null);
      if (recorder.current !== rec) return false; // stopped meanwhile: the stop sends what is left, with this part
      // Complete, and the person has not started speaking again: done listening.
      if (t.complete !== false && words && !ep.speechSinceCut) return true;
      setChecking(t.complete === false ? "go_on" : null);
      return false;
    })();
    inflight.current = job;
    void job.then((done) => {
      inflight.current = null;
      // Complete: finish now if the quiet after the last word is already long enough, else at the next reading that is.
      if (done && ep.current().pauseMs >= ep.config.confirmQuietMs) void stopRef.current();
      else if (done) finishWhenQuiet.current = true;
      // The person went on while this part was checked and has paused again: check the next part now.
      else if (recorder.current === rec && endpointer.current === ep && ep.current().segmentReady) sendPartRef.current();
    });
  }
  const sendPartRef = useRef(sendPart);
  sendPartRef.current = sendPart;

  function abandonListening() {
    recorder.current?.cancel();
    recorder.current = null;
    endpointer.current = null;
    pieces.current = [];
    listenGen.current++;
    setChecking(null);
    setListen(null);
  }

  /**
   * Ends listening and sends what is left — once (the recorder is taken first, so the end-of-speech decision, the Stop
   * button and the time limit cannot send twice). Parts already sent are not sent again; the command is interpreted
   * once, from all its parts. If nobody spoke, nothing is sent at all (D-080, D-081).
   */
  async function stopListening() {
    const rec = recorder.current;
    if (!rec) return;
    recorder.current = null;
    const ep = endpointer.current;
    endpointer.current = null;
    setListen(null);
    setChecking(null);
    setPhase("transcribing");
    if (inflight.current) await inflight.current; // a part being checked is part of this command
    const rest = ep?.remainingParts() ?? null;
    if (!rest && pieces.current.length === 0 && ep?.decision === "no_speech") {
      rec.cancel();
      if (quantityOpenRef.current) return backToChoices(null); // silence is not an answer: the choices are still there
      tell({ text: say_.heardNothingSilent, tone: "warn" });
      setPhase("notice");
      return;
    }
    if (rest || pieces.current.length === 0) {
      let audio: Uint8Array;
      try {
        // Pressing Stop before any speech was detected sends the whole recording: the person may speak softly.
        audio = await rec.stop(rest ?? undefined);
      } catch (e) {
        if (pieces.current.length === 0) {
          if (quantityOpenRef.current) return backToChoices(say_.quantity.notHeard);
          // Too short or silent: nothing was sent.
          tell({ text: say_.error(noTyping((e as Error).message)), tone: "error" });
          setRetry(() => () => void startListening());
          setPhase("error");
          return;
        }
        await understandAll();
        return;
      }
      await sendRecording(audio, newRequestId());
      return;
    }
    rec.cancel(); // everything said was already sent
    await understandAll();
  }
  const stopRef = useRef(stopListening);
  stopRef.current = stopListening;

  /** The microphone stopped delivering audio mid-sentence: nothing is sent; the person can try again. */
  function interrupted() {
    if (!recorder.current) return;
    abandonListening();
    if (quantityOpenRef.current) return backToChoices(say_.quantity.notHeard);
    tell({ text: say_.micInterrupted, tone: "error", detail: say_.micHelp });
    setRetry(() => () => void startListening());
    setPhase("error");
  }
  const interruptedRef = useRef(interrupted);
  interruptedRef.current = interrupted;

  /** The last part of a command. The same requestId on a retry: the server replays the first answer instead of transcribing again. */
  async function sendRecording(audio: Uint8Array, requestId: string) {
    setPhase("transcribing");
    let transcription: Transcription & { heardLanguage?: HeardLanguage };
    try {
      transcription = await transcribe(audio, requestId, pieces.current.map((x) => x.text).join(" ") || undefined);
    } catch (e) {
      failed(e, () => void sendRecording(audio, requestId));
      return;
    }
    const words = transcription.transcript?.trim();
    if (words) pieces.current.push({ id: transcription.id, text: words });
    noteHeard(transcription.heardLanguage);
    await understandAll();
  }

  /** Interprets the whole command — all its parts, as one sentence — exactly once. */
  async function understandAll() {
    const all = pieces.current;
    pieces.current = [];
    if (all.length === 0) {
      if (quantityOpenRef.current) return backToChoices(say_.quantity.notHeard);
      tell({ text: say_.heardNothing, tone: "warn" });
      setPhase("notice");
      return;
    }
    setHeard(all.map((x) => x.text).join(" "));
    const ids = all.map((x) => x.id);
    await understand(ids.length === 1 ? ids[0] : ids, newRequestId());
  }

  async function understand(transcriptionId: string | string[], requestId: string) {
    setPhase("thinking");
    try {
      // An answer to the two choices says so, and the server can then only take one of them (D-096).
      const offered = quantityOpenRef.current ? asked?.options : undefined;
      respond(await interpret(transcriptionId, requestId, { carry: carry.current, ...languageExtra(), ...(offered ? { offered } : {}) }));
    } catch (e) {
      failed(e, () => void understand(transcriptionId, requestId));
    }
  }


  async function onDecide(proposal: Proposal, confirm: boolean, confirmedValue?: string) {
    // Declining is not the change running: nothing on the table may say it is.
    if (!confirm) setCurrent(null);
    setPhase("applying");
    const before = reviewRef.current; // names a removed or moved line after the change
    try {
      const language = languageExtra();
      const decided = await (language ? decide(proposal, confirm, confirmedValue, language) : decide(proposal, confirm, confirmedValue));
      const applied = decided ?? proposal;
      const server = decided?.reply;
      if (server) noteLanguage(server.language);
      setWaiting(null);
      if (confirm) {
        setCurrent(applied);
        setLastApplied(applied); // a confirmed change can be undone like one applied at once
        tell({ text: server?.text ?? doneText(applied, before, lang), spoken: server?.spoken, tone: "ok", language: server?.language });
        setPhase("done");
      } else {
        onFocus(null);
        setCurrent(null);
        tell({ text: server?.text ?? say_.declined, language: server?.language });
        setPhase("notice");
      }
    } catch (e) {
      const err = e as ApiError;
      tell(errorReply(err));
      if (!confirm) setCurrent(proposal);
      if (RELOAD_CODES.has(err.code)) {
        setWaiting(null);
        onFocus(null);
        setRetry(() => () => void startListening());
        setPhase("error");
      } else setPhase("confirming"); // the card stays, so the same decision can be sent again
    }
  }

  /** A command without a recording: a number chosen on screen, or "undo" (D-079). */
  async function sendCommand(text: string, extra?: { carry?: Carry; chosenValue?: string }, refused?: (e: ApiError) => boolean) {
    if (!command) return;
    stopSpeaking();
    setAsked(null);
    setRetry(null);
    setPhase("thinking");
    // A tapped button says nothing about language: the server keeps the conversation's (D-094).
    const language = languageExtra();
    try {
      respond(await command(text, extra || language ? { ...extra, ...language } : undefined));
    } catch (e) {
      if (refused?.(e as ApiError)) return;
      failed(e, () => void sendCommand(text, extra, refused));
    }
  }

  /** The two choices stay open when an answer settled nothing: nothing was saved, and asking again is the whole recovery. */
  function backToChoices(problem: string | null) {
    setQuantityError(problem);
    setPhase("asking");
  }

  /**
   * A tap is the answer to the server's question: the same request as any number chosen on screen, so it is validated,
   * audited and saved as any other change. It can run once at a time, and a retry reuses its request id, so the server
   * returns what it did rather than doing it again (D-096). The dialog stays, showing the number, until the server answers.
   */
  async function chooseQuantity(value: string) {
    const question = asked;
    if (!question || !command || choosing.current) return;
    choosing.current = true;
    setChosenAnswer(value);
    setQuantityError(null);
    stopSpeaking();
    if (recorder.current) abandonListening();
    setPhase("asking");
    const requestId = choiceIds.current.get(value) ?? newRequestId();
    choiceIds.current.set(value, requestId);
    try {
      respond(await command(value, { carry: question.carry, chosenValue: value, requestId, ...languageExtra() }));
    } catch (e) {
      const err = e as ApiError;
      readAloud(sayIn(lastLanguage.current ?? replyLang).quantity.saveFailed, lastLanguage.current ?? undefined);
      backToChoices(err.code === "VALIDATION_FAILED" ? err.message : say_.quantity.saveFailed);
    } finally {
      choosing.current = false;
      setChosenAnswer(null);
    }
  }

  /**
   * Which line (D-098). When the answer leaves nothing in doubt the server saves the change and only then is success
   * shown (D-099). A retry is safe, because the server claims an answer once and replays it.
   */
  async function chooseLine(clarificationId: string, candidateId: string) {
    if (choosing.current) return;
    choosing.current = true;
    setChosenAnswer(candidateId);
    setQuantityError(null);
    stopSpeaking();
    try {
      const language = languageExtra();
      respond(await (language ? resolveClarification(clarificationId, candidateId, language) : resolveClarification(clarificationId, candidateId)));
    } catch (e) {
      const err = e as ApiError;
      // The question itself has ended (it expired, or the document changed): say so, and the button comes back.
      if (err.code === "CLARIFICATION_CLOSED" || err.code === "STALE_CLARIFICATION") {
        setWaiting(null);
        failed(e, () => void startListening());
      } else {
        readAloud(sayIn(lastLanguage.current ?? replyLang).quantity.lineFailed, lastLanguage.current ?? undefined);
        setQuantityError(say_.quantity.lineFailed);
      }
    } finally {
      choosing.current = false;
      setChosenAnswer(null);
    }
  }

  /** Going back drops the whole question: nothing was changed, and the next command starts afresh. */
  function cancelQuantity() {
    abandonListening();
    stopSpeaking();
    carry.current = undefined;
    setAsked(null);
    setQuantityError(null);
    setReply(null);
    setHeard(null);
    setPhase("ready");
  }

  async function choose(clarificationId: string, candidateId: string) {
    setWaiting(null);
    setPhase("thinking");
    try {
      const language = languageExtra();
      respond(await (language ? resolveClarification(clarificationId, candidateId, language) : resolveClarification(clarificationId, candidateId)));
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
  const words = phaseWordsIn(replyLang);
  const listening = phase === "listening";
  const processing = phase === "transcribing" || phase === "thinking" || phase === "applying";
  const decisionOpen = phase === "confirming" || phase === "choosing";
  const micUsable = voiceEnabled && !disabled && !processing && !decisionOpen;
  // While listening: waiting for speech, hearing it, or a pause — a pause says it is still listening (D-080).
  const paused = listening && listen?.state === "paused" && listen.pauseMs >= (endpoint?.pauseNoticeMs ?? ENDPOINT_DEFAULTS.pauseNoticeMs);
  // A part is being checked and the person has not gone on: the screen moves to processing at once (D-081).
  const checkingNow = listening && checking === "checking" && listen?.state !== "speaking";
  const listenWords = !listening
    ? null
    : checkingNow
      ? say_.checkingWords
      : paused
        ? say_.listenPaused
        : listen?.state === "speaking" || listen?.state === "paused"
          ? say_.listenSpeaking
          : null;
  const title = !voiceEnabled ? words.notice : speaking && !listening && !processing ? words.speaking : (listenWords ?? words[phase]);
  const sendsIn = paused && listen?.endsInMs != null && listen.endsInMs <= 3500 ? Math.ceil(listen.endsInMs / 1000) : null;
  const canSpeak = Boolean(speak) || browserVoice;
  const crumbs = current && (decisionOpen || phase === "applying" || phase === "done") ? focusLabel(current, currentReview.current ?? review, lang) : [];
  // The tables follow this state and nothing else (D-090).
  const found = phase === "info" && reply?.items?.some((i) => i.target?.rowId) ? reply.items.flatMap((i) => (i.target ? [i.target] : [])) : null;
  // On Retailers the agent goes back to work behind a dialog while an answer is checked (D-098), and waits while it is open.
  const answerInWork = chosenAnswer !== null || phase === "transcribing" || phase === "thinking";
  const scenePhase: VoiceState = !dialogOpen ? phase : inline && answerInWork ? "thinking" : "asking";
  const scene = voiceScene({ phase: scenePhase, proposal: current, review: currentReview.current ?? review, found, direct, failed: reply?.tone === "error" });
  const sceneKey = JSON.stringify(scene);
  useEffect(() => {
    onScene?.(scene);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the scene's content is the dependency
  }, [sceneKey]);

  // While the prompt is open and the stream is opening, the button keeps saying what it was asked to do.
  const label = voiceLabel({ phase, task: scene.task, voiceEnabled, replyTone: reply?.tone, microphone: askingNow ? "prompt" : mic.state });
  const micAllowed = mic.state === "granted" && !askingNow;
  // Once the command has been sent the agent is the focus (D-094): the button goes, the status takes its place, and the
  // card steps aside while the work runs. It stays hidden through the spoken reply, then the screen is ready again.
  const agentWorking = phase === "transcribing" || phase === "thinking" || phase === "applying";
  // The quantity dialog (D-095) has the screen to itself: no button, no card, and no recording can start behind it.
  const buttonAway = voiceEnabled && (agentWorking || phase === "done" || dialogOpen);
  // Listening for the answer starts by itself once the question has been said, and at most twice: the person has just
  // spoken to the assistant and it has asked them something. Silence sends nothing.
  useEffect(() => {
    if (!listenAfterSpeech || !quantityOpen || phase !== "asking" || speaking || chosenAnswer !== null) return;
    if (mic.state !== "granted" || answerTries.current >= MAX_ANSWER_TRIES) return;
    answerTries.current += 1;
    void startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once for each question said
  }, [listenAfterSpeech]);
  const pill = useRef<HTMLButtonElement>(null);
  const wasAway = useRef(false);
  useEffect(() => {
    // The button had the keyboard focus when it left: give it back, rather than dropping it on the page.
    if (wasAway.current && !buttonAway && document.activeElement === document.body) pill.current?.focus({ preventScroll: true });
    wasAway.current = buttonAway;
  }, [buttonAway]);
  // Waiting for speech it sits over the tables, as designed. While the agent works it docks by the card, because the line
  // it is working on is scrolled to the middle of the screen.
  const centred = phase === "ready" || phase === "listening";
  const hasCard = !voiceEnabled || phase !== "ready" || Boolean(reply) || speaking || Boolean(voiceNote);
  return (
    <section className={`vf vf-${phase}${speaking ? " is-speaking" : ""}${inline ? " vf-inline" : ""}`} aria-labelledby="voice-h" lang={HTML_LANG[replyLang]}>
      <h2 id="voice-h" className="visually-hidden">Voice Assistant</h2>
      <div className="vf-tools">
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
      </div>

      {/* Without a card the state is still announced. */}
      {!hasCard && <p className="visually-hidden vf-title" role="status" aria-live="polite">{title}</p>}

      <div className={`vf-dock${centred ? " centred" : ""}`}>
        {dialogOpen ? null : buttonAway ? (
          // Once saved, the table and the spoken reply say so (D-095): this stays for screen readers only.
          <p className={`${phase === "done" ? "visually-hidden " : ""}agent-status vf-status`} role="status" aria-live="polite">{label}</p>
        ) : (
          <ListeningButton
            ref={pill}
            label={label}
            recording={listening}
            held={Boolean(paused)}
            disabled={listening ? false : !micUsable || mic.state === "checking" || askingNow}
            unavailable={!voiceEnabled}
            actionLabel={!micAllowed ? "" : listening ? say_.stop : say_.speak}
            onClick={() => void (listening ? stopListening() : micAllowed ? startListening() : askForMicrophone())}
          />
        )}
        {hasCard && (
        <div className="vf-card" hidden={agentWorking || dialogOpen}>
          <p className="vf-title" role="status" aria-live="polite">
            {title}
            {listening && <span className="vf-time"> {seconds}s / {MAX_RECORDING_MS / 1000}s</span>}
            {listening && (
              <span className="vf-listen-note" aria-live="polite">
                {checkingNow ? "" : checking === "go_on" && listen?.state !== "speaking" ? say_.goOn : paused ? (sendsIn !== null ? say_.sendingIn(sendsIn) : say_.takeYourTime) : listen?.heardSpeech ? "" : say_.speakNow}
              </span>
            )}
          </p>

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

          {reply && !(waiting?.status === "proposal_created" && waiting.reply) && (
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

          {voiceNote && <p className="small muted vf-voice-note">{voiceNote}</p>}

          {waiting?.status === "proposal_created" && (
            <div className="vf-confirm">
              <ProposalCard
                key={waiting.proposal.id}
                proposal={waiting.proposal}
                busy={phase === "applying" || disabled}
                label={`Confirm: ${waiting.proposal.preview.summary}`}
                showTranscript={false}
                lang={lang}
                question={waiting.reply?.text ?? confirmQuestion(waiting.proposal, review, lang)}
                confirmText={confirmLabel(waiting.proposal, lang)}
                numberPad
                onDecide={(c, v) => void onDecide(waiting.proposal, c, v)}
              />
            </div>
          )}
          {waiting?.status === "clarification_required" && waiting.clarificationId && !lineQuestion && (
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
          {phase === "asking" && !quantityOpen && asked?.options && asked.options.length > 0 && (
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
        </div>
        )}
      </div>
      {quantityOpen && asked?.options && (
        <ChoiceDialog
          words={say_.quantity}
          title={say_.quantity.title}
          about={asked.quantityFor ?? [asked.carry.product, asked.carry.retailer].filter(Boolean).join(" · ")}
          options={asked.options.map((n) => ({ value: n, label: n }))}
          chosen={chosenAnswer}
          busy={chosenAnswer !== null || phase === "transcribing" || phase === "thinking"}
          listening={listening}
          error={quantityError}
          onChoose={(value) => void chooseQuantity(value)}
          onListen={mic.state === "granted" && voiceEnabled ? () => void startListening() : undefined}
          onCancel={cancelQuantity}
        />
      )}
      {lineQuestion && (
        <ChoiceDialog
          words={say_.quantity}
          title={say_.quantity.whichLine}
          lines
          options={lineQuestion.candidates.map((c) => ({ value: c.id, label: c.label }))}
          chosen={chosenAnswer}
          busy={chosenAnswer !== null}
          error={quantityError}
          onChoose={(id) => void chooseLine(lineQuestion.clarificationId!, id)}
          onCancel={() => void cancelQuestion(lineQuestion.clarificationId!)}
        />
      )}
    </section>
  );
}
