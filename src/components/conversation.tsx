"use client";

import { useEffect, useRef, useState } from "react";
import type { Proposal, Transcription } from "@/domain/actions";
import type { Issue, ReviewState } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import type { NavigationTarget } from "@/server/voice/ports";
import { newRequestId, type ApiError } from "./api";
import { ProposalCard } from "./assistant";
import {
  CONFIRM_FIRST,
  PHASE_WORDS,
  SAY,
  SUGGESTIONS,
  confirmLabel,
  confirmQuestion,
  doneText,
  greeting,
  itemText,
  proposalFocus,
  refusal,
  workingOn,
  type FocusTarget,
  type Lang,
} from "./conversation-text";
import { MAX_RECORDING_MS, startFailureMessage, startMicRecording, type Recorder, type StartRecording } from "./voice-assistant";
import { RELOAD_CODES, recoveryHint } from "./workflow";

/**
 * The conversational assistant beside the retailer tables (D-075). It is a different face on the same path as the
 * command box (D-021): typed text or a recording transcribed on the server (Gnani when speech is on) → the command
 * interpreter → a proposal shown as a card → applied only when the employee confirms (a spoken or typed number must be
 * re-checked, D-033/D-068) → audited. It never approves orders. It speaks Hinglish by default, or English (D-076);
 * what it says comes from conversation-text.ts. Replies can be read aloud by the speech service (Gnani) or, when none
 * is configured or it fails, by the browser's own voice.
 */
export type ConversationPhase = "idle" | "listening" | "transcribing" | "thinking" | "confirming" | "applying";

type Tone = "working" | "ok" | "warn" | "error";
interface Item {
  message: string;
  target?: FocusTarget;
}
interface Message {
  id: number;
  from: "ai" | "user";
  text: string;
  /** How a user message arrived (D-071 wording). */
  via?: "typed" | "spoken";
  tone?: Tone;
  /** The server's exact words when the reply is a translation that leaves something out. */
  detail?: string | null;
  items?: Item[];
  table?: Extract<ActionOutcome, { status: "answer" }>["table"];
}

/** An outcome still waiting for the employee: a change to confirm, or a question with choices. */
type Waiting = Extract<ActionOutcome, { status: "proposal_created" }> | Extract<ActionOutcome, { status: "clarification_required" }>;

const errorText = (e: ApiError) => [e.message, recoveryHint(e.code)].filter(Boolean).join(" ");
const LANG_KEY = "assistant-language";
function savedLang(): Lang {
  try {
    return localStorage.getItem(LANG_KEY) === "english" ? "english" : "hinglish";
  } catch {
    return "hinglish";
  }
}

export function ConversationPanel({
  review,
  issues,
  disabled,
  send,
  transcribe,
  interpret,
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
}: {
  review: ReviewState;
  issues: Issue[];
  disabled: boolean;
  /** Typed text → POST /api/batches/:id/commands. */
  send: (text: string, requestId: string) => Promise<ActionOutcome>;
  /** A recording → POST /api/voice/transcriptions (refused when speech is off). */
  transcribe: (audio: Uint8Array) => Promise<Transcription>;
  /** A transcription → POST /api/batches/:id/commands { transcriptionId }. */
  interpret: (transcriptionId: string) => Promise<ActionOutcome>;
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
}) {
  const [lang, setLangState] = useState<Lang>(() => initialLang ?? savedLang());
  useEffect(() => onLangChange?.(lang), [lang, onLangChange]);
  const say_ = SAY[lang];
  const nextId = useRef(1);
  /** The greeting describes the document as it was read; it follows the language toggle. */
  const opening = useRef({ review, issues });
  const [messages, setMessages] = useState<Message[]>(() => [{ id: 0, from: "ai", text: "" }]);
  const [waiting, setWaitingState] = useState<Waiting | null>(null);
  const [phase, setPhase] = useState<ConversationPhase>("idle");
  const [text, setText] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [speakAloud, setSpeakAloud] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const recorder = useRef<Recorder | null>(null);
  const unanswered = useRef<{ text: string; requestId: string } | null>(null);
  const logRef = useRef<HTMLOListElement | null>(null);
  const reviewRef = useRef(review);
  reviewRef.current = review;
  /** Replies are read one after another, never over each other. */
  const speechQueue = useRef<Promise<void>>(Promise.resolve());

  const setLang = (l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem(LANG_KEY, l);
    } catch {
      // The choice then lasts for this page only.
    }
  };

  useEffect(() => () => recorder.current?.cancel(), []);
  // Keeps the newest message in view inside the conversation box only (never scrolls the page away from the tables).
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [messages, waiting, phase]);
  useEffect(() => {
    if (phase !== "listening") return;
    setSeconds(0);
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  /** Reads one reply aloud: the speech service first, the browser's voice if it is off or fails. */
  function readAloud(words: string) {
    speechQueue.current = speechQueue.current.then(async () => {
      setSpeaking(true);
      try {
        const audio = speak ? await speak(words).catch(() => null) : null;
        if (audio) {
          const url = URL.createObjectURL(audio);
          await new Promise<void>((done) => {
            const player = new Audio(url);
            player.onended = player.onerror = () => done();
            player.play().catch(() => done());
          });
          URL.revokeObjectURL(url);
        } else if (browserVoice) {
          await new Promise<void>((done) => {
            const u = new SpeechSynthesisUtterance(words);
            u.lang = lang === "hinglish" ? "hi-IN" : "en-IN";
            u.onend = u.onerror = () => done();
            window.speechSynthesis.speak(u);
          });
        }
      } finally {
        setSpeaking(false);
      }
    });
  }

  const say = (m: Omit<Message, "id">) => {
    const id = nextId.current++;
    setMessages((all) => [...all, { ...m, id }]);
    if (m.from === "ai" && speakAloud) readAloud(m.text);
    return id;
  };
  const update = (id: number, patch: Partial<Message>) => setMessages((all) => all.map((m) => (m.id === id ? { ...m, ...patch } : m)));

  const setWaiting = (w: Waiting | null) => {
    setWaitingState(w);
    const proposal = w?.status === "proposal_created" ? w.proposal : null;
    onPendingChange?.(Boolean(proposal));
    onProposalChange?.(proposal);
  };

  /** Turns one server answer into what the assistant says, and what the tables show. */
  function respond(o: ActionOutcome) {
    onAttention([]);
    const r = reviewRef.current;
    switch (o.status) {
      case "proposal_created": {
        onFocus(proposalFocus(o.proposal, r));
        say({ from: "ai", text: `${workingOn(o.proposal, r, lang)} ${CONFIRM_FIRST[lang]}`, tone: "working" });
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
        say({ from: "ai", text: words, tone: "warn", detail: lang === "hinglish" ? o.message : null });
        if (choose) {
          setWaiting(o);
          setPhase("confirming");
        } else {
          setPhase("idle");
        }
        return;
      }
      case "answer": {
        const items = o.items.map((i) => ({
          message: itemText(i, r, lang),
          target: i.groupId || i.rowId ? { groupId: i.groupId ?? (i.rowId ? (r.rows.find((row) => row.id === i.rowId)?.groupId ?? null) : null), rowId: i.rowId, field: i.field } : undefined,
        }));
        let reply = o.message;
        if (o.query === "missing_info") {
          say({ from: "ai", text: say_.checkingMissing, tone: "working" });
          reply = items.length === 0 ? say_.nothingMissing : say_.foundMissing(items.length);
        } else if (o.query === "populate") {
          const counts = (o.table ?? []).filter((t) => t.lines.length > 0 && !/needs review/i.test(t.retailer)).map((t) => `${t.retailer} (${t.lines.length})`).join(", ");
          reply = say_.placed(counts, items.length);
        } else if (o.query === "summary") reply = o.table?.length ? say_.summary : o.message;
        else if (o.query === "quantities_by_retailer") reply = say_.byRetailer;
        else if (o.query === "needs_review") reply = say_.needsReview(items.length);
        onAttention(items.flatMap((i) => (i.target ? [i.target] : [])));
        say({ from: "ai", text: reply, items, table: o.table, tone: items.length > 0 ? "warn" : o.query === "populate" ? "ok" : undefined });
        setPhase("idle");
        return;
      }
      case "approval_requested":
        say({ from: "ai", text: lang === "hinglish" ? say_.approval : `${o.message} ${say_.approval}`, tone: "warn", detail: lang === "hinglish" ? o.message : null });
        setPhase("idle");
        return;
      case "navigate":
        say({ from: "ai", text: say_.navigate });
        setPhase("idle");
        onNavigate(o.to, o.retailer);
        return;
      case "read_offered":
        say({ from: "ai", text: say_.notRead(o.documentName) });
        setPhase("idle");
        return;
      case "unsupported": {
        const { text: words, detail } = refusal(o.reason, lang);
        say({ from: "ai", text: words, tone: "warn", detail });
        setPhase("idle");
      }
    }
  }

  function failed(e: unknown) {
    say({ from: "ai", text: say_.error(errorText(e as ApiError)), tone: "error" });
    setPhase("idle");
  }

  async function submit(command: string) {
    if (!command.trim() || phase !== "idle") return;
    const clean = command.trim();
    say({ from: "user", text: clean, via: "typed" });
    setText("");
    setPhase("thinking");
    const requestId = unanswered.current?.text === clean ? unanswered.current.requestId : newRequestId();
    try {
      unanswered.current = null;
      respond(await send(clean, requestId));
    } catch (e) {
      if ((e as ApiError).code === "NETWORK") unanswered.current = { text: clean, requestId };
      failed(e);
    }
  }

  async function startListening() {
    try {
      recorder.current = await startRecording(() => void stopListening());
      setPhase("listening");
    } catch (e) {
      say({ from: "ai", text: say_.micFailed(startFailureMessage(e)), tone: "error" });
    }
  }

  function discard() {
    recorder.current?.cancel();
    recorder.current = null;
    setPhase("idle");
    say({ from: "ai", text: say_.discarded });
  }

  async function stopListening() {
    const rec = recorder.current;
    if (!rec) return;
    recorder.current = null;
    setPhase("transcribing");
    const heard = say({ from: "user", text: "…", via: "spoken" });
    try {
      const transcription = await transcribe(await rec.stop());
      update(heard, { text: transcription.transcript || say_.heardNothing });
      setPhase("thinking");
      respond(await interpret(transcription.id));
    } catch (e) {
      update(heard, { text: say_.notUnderstoodShort });
      failed(e);
    }
  }

  async function onDecide(proposal: Proposal, confirm: boolean, confirmedValue?: string) {
    setPhase("applying");
    const before = reviewRef.current; // names a removed or moved line after the change
    try {
      const applied = (await decide(proposal, confirm, confirmedValue)) ?? proposal;
      setWaiting(null);
      say(confirm ? { from: "ai", text: doneText(applied, before, lang), tone: "ok" } : { from: "ai", text: say_.declined });
      if (!confirm) onFocus(null);
      setPhase("idle");
    } catch (e) {
      if (RELOAD_CODES.has((e as ApiError).code)) {
        setWaiting(null);
        onFocus(null);
      }
      failed(e);
      if (!RELOAD_CODES.has((e as ApiError).code)) setPhase("confirming");
    }
  }

  async function choose(clarificationId: string, candidateId: string, label: string) {
    say({ from: "user", text: label, via: "typed" });
    setWaiting(null);
    setPhase("thinking");
    try {
      respond(await resolveClarification(clarificationId, candidateId));
    } catch (e) {
      failed(e);
    }
  }

  async function cancelQuestion(clarificationId: string) {
    setWaiting(null);
    try {
      await cancelClarification(clarificationId);
    } catch {
      // Unanswered questions expire on their own; nothing was changed either way.
    }
    say({ from: "ai", text: say_.droppedQuestion });
    setPhase("idle");
  }

  // A proposal the server closed (expired, or the document changed) can never be applied.
  const shownId = waiting?.status === "proposal_created" ? waiting.proposal.id : null;
  const closedKey = closedProposalIds.join(",");
  useEffect(() => {
    if (!shownId || !closedKey.split(",").includes(shownId)) return;
    setWaiting(null);
    onFocus(null);
    setPhase("idle");
    say({ from: "ai", text: say_.expired, tone: "warn" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownId, closedKey]);

  const busy = disabled || phase !== "idle";
  const words = PHASE_WORDS[lang];
  const indicator = speaking ? words.speaking : phase === "listening" ? `${words.listening} ${seconds}s (max ${MAX_RECORDING_MS / 1000}s)` : words[phase];
  const active = speaking || phase !== "idle";
  const canSpeak = Boolean(speak) || browserVoice;
  return (
    <section className="convo" aria-labelledby="convo-h" lang={lang === "hinglish" ? "hi-Latn" : "en"}>
      <header className="convo-head">
        <h2 id="convo-h">Assistant</h2>
        <span className={`convo-status${active ? " active" : ""} phase-${speaking ? "speaking" : phase}`} role="status" aria-live="polite">
          <span className="convo-dot" aria-hidden="true" />
          {indicator}
        </span>
        <span className="convo-lang" role="group" aria-label="Language">
          <button type="button" className={`chip${lang === "hinglish" ? " on" : ""}`} aria-pressed={lang === "hinglish"} onClick={() => setLang("hinglish")}>Hinglish</button>
          <button type="button" className={`chip${lang === "english" ? " on" : ""}`} aria-pressed={lang === "english"} onClick={() => setLang("english")}>English</button>
        </span>
        {canSpeak && (
          <label className="small convo-aloud">
            <input type="checkbox" checked={speakAloud} onChange={(e) => setSpeakAloud(e.target.checked)} /> {say_.aloud}
          </label>
        )}
      </header>

      <ol ref={logRef} className="convo-log" role="log" aria-label="Conversation" aria-live="polite">
        {messages.map((m) => (
          <li key={m.id} className={`msg ${m.from}${m.tone ? ` ${m.tone}` : ""}`}>
            {m.from === "user" && <span className="msg-via">{m.via === "spoken" ? say_.you.spoken : say_.you.typed}</span>}
            <p>{m.id === 0 ? greeting(opening.current.review, opening.current.issues, lang) : m.text}</p>
            {m.detail && <p className="msg-detail" lang="en">{m.detail}</p>}
            {m.items && m.items.length > 0 && (
              <ul className="msg-items">
                {m.items.map((it, i) => (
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
            {m.table?.map((t, i) => (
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
          </li>
        ))}
        {(phase === "thinking" || phase === "transcribing" || phase === "applying") && (
          <li className="msg ai typing" aria-label={words[phase]}>
            <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>
          </li>
        )}
        {waiting?.status === "proposal_created" && (
          <li className="msg ai action">
            <ProposalCard
              key={waiting.proposal.id}
              proposal={waiting.proposal}
              busy={phase === "applying" || disabled}
              label={`Confirm: ${waiting.proposal.preview.summary}`}
              showTranscript={false}
              lang={lang}
              question={confirmQuestion(waiting.proposal, review, lang)}
              confirmText={confirmLabel(waiting.proposal, lang)}
              onDecide={(c, v) => void onDecide(waiting.proposal, c, v)}
            />
          </li>
        )}
        {waiting?.status === "clarification_required" && waiting.clarificationId && (
          <li className="msg ai action">
            <div className="actions" role="group" aria-label="Choose one">
              {waiting.candidates.map((c) => (
                <button key={c.id} className="btn" disabled={disabled} onClick={() => void choose(waiting.clarificationId!, c.id, c.label)}>
                  {c.label}
                </button>
              ))}
              <button className="btn link" disabled={disabled} onClick={() => void cancelQuestion(waiting.clarificationId!)}>
                {say_.noneOfThese}
              </button>
            </div>
            <p className="small muted">{say_.chooseHint}</p>
          </li>
        )}
      </ol>

      {phase === "idle" && (
        <div className="convo-suggestions" role="group" aria-label="Suggestions">
          {SUGGESTIONS[lang].map((s) => (
            <button key={s} type="button" className="chip" disabled={disabled} onClick={() => void submit(s)}>{s}</button>
          ))}
        </div>
      )}

      <form
        className="convo-input"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(text);
        }}
      >
        {phase === "listening" ? (
          <>
            <span className="convo-listening" aria-hidden="true"><i /><i /><i /><i /><i /></span>
            <button type="button" className="btn primary" onClick={() => void stopListening()}>{say_.stop}</button>
            <button type="button" className="btn link" onClick={discard}>{say_.discard}</button>
          </>
        ) : (
          <>
            <label htmlFor="convo-text" className="visually-hidden">Message to the assistant</label>
            <input
              id="convo-text"
              value={text}
              maxLength={500}
              disabled={busy}
              placeholder={phase === "confirming" ? say_.confirmFirstPlaceholder : say_.placeholder}
              onChange={(e) => setText(e.target.value)}
            />
            <button type="submit" className="btn" disabled={busy || !text.trim()}>{say_.send}</button>
            <button type="button" className="btn mic" disabled={busy} onClick={() => void startListening()} aria-label="Speak a command">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/figma/micro.png" alt="" width={18} height={18} /> {say_.speak}
            </button>
          </>
        )}
      </form>
      <p className="small muted convo-hint">{say_.hint}</p>
    </section>
  );
}
