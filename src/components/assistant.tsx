"use client";

import { useEffect, useRef, useState } from "react";
import type { PreviewChange, Proposal } from "@/domain/actions";
import type { FieldSnapshot } from "@/domain/types";
import type { ActionOutcome } from "@/server/service";
import type { NavigationTarget } from "@/server/voice/ports";
import { newRequestId, type ApiError } from "./api";
import { valueCheckLabel } from "./value-check";
import { DevRecordingLink, MAX_RECORDING_MS, startFailureMessage, startMicRecording, type Recorder, type StartRecording } from "./voice-assistant";
import { RELOAD_CODES, recoveryHint } from "./workflow";

const show = (v: FieldSnapshot | string | null): string => {
  if (v === null) return "—";
  if (typeof v === "string") return v;
  if (v.status === "present") return v.value ?? "";
  if (v.status === "unclear") return `unclear (“${v.raw ?? "?"}”)`;
  return v.status.replace("_", " ");
};

/**
 * Shown where data would be when nobody is signed in (D-063): the screen opens without a redirect, the data stays
 * behind sign-in. The link returns to this page afterwards.
 */
export function SignInPrompt({ what = "your documents" }: { what?: string }) {
  const here = typeof window === "undefined" ? "/" : window.location.pathname + window.location.search;
  return (
    <div className="banner info sign-in-prompt" role="status">
      Sign in to see {what}. <a className="btn primary" href={`/login?next=${encodeURIComponent(here)}`}>Sign in</a>
    </div>
  );
}

/** An error message from the server plus what the employee can do about it. */
export function ErrorNote({ error }: { error: { message: string; code?: string } }) {
  if (error.code === "UNAUTHENTICATED") return <SignInPrompt />;
  const hint = recoveryHint(error.code);
  return (
    <div className="banner error" role="alert">
      {error.message}
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

/**
 * How the command text is introduced (D-071): a spoken command shows what speech recognition heard, a typed one what
 * was typed, so a typed command is never mistaken for a voice test (Production test, 2026-11-03).
 */
export const transcriptLabel = (spoken: boolean) => (spoken ? "Spoken — heard as:" : "Typed:");

/**
 * A proposed change waiting for the employee's decision. Nothing has been changed:
 * only "confirm" applies it, through the backend's revision and status checks.
 */
/**
 * Digit buttons for the exact-number check on the voice-first screen (D-078): the same check as the text box (D-033) —
 * nothing is pre-filled for a possibly misheard number — without a keyboard. The entered number is shown in `id`.
 */
export function NumberPad({ id, value, disabled, lang, onChange }: { id: string; value: string; disabled: boolean; lang: "english" | "hinglish"; onChange: (value: string) => void }) {
  const press = (key: string) => {
    if (key === "back") return onChange(value.slice(0, -1));
    if (key === "." && value.includes(".")) return;
    if (value.length >= 10) return;
    onChange(value + key);
  };
  return (
    <span className="number-pad">
      <output id={id} className="number-pad-value" aria-live="polite">{value || "–"}</output>
      <span className="number-pad-keys" role="group" aria-label="Number buttons">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "back"].map((k) => (
          <button key={k} type="button" className="btn key" disabled={disabled} aria-label={k === "back" ? (lang === "hinglish" ? "Aakhri number mitaiye" : "Delete last digit") : k} onClick={() => press(k)}>
            {k === "back" ? "⌫" : k}
          </button>
        ))}
      </span>
    </span>
  );
}

export function ProposalCard({
  proposal,
  busy,
  onDecide,
  label = "Proposed change",
  showTranscript = true,
  lang = "english",
  question,
  confirmText,
  numberPad = false,
}: {
  proposal: Proposal;
  busy: boolean;
  onDecide: (confirm: boolean, confirmedValue?: string) => void;
  label?: string;
  /** Off in the conversation (D-075), whose transcript already shows what was said or typed. */
  showTranscript?: boolean;
  /** The conversation's language (D-076): its own question and button words; the table keeps the exact values. */
  lang?: "english" | "hinglish";
  question?: string;
  confirmText?: string;
  /** Voice-first screen (D-078): the exact number is entered on on-screen digit buttons instead of a text box. */
  numberPad?: boolean;
}) {
  const hi = lang === "hinglish";
  const check = proposal.valueCheck;
  // A possibly misheard number is not pre-filled: the employee types it (D-033).
  const [value, setValue] = useState(check && !check.mustRetype ? check.value : "");
  // Voice-first: a number already filled in is decided by Confirm or Decline. Keys here would add to it: a filled-in 12 and
  // two presses saved 1255 in a live test (D-098). The pad is only for a number that has to be entered from nothing.
  const showValue = Boolean(check) && !(numberPad && check && !check.mustRetype);
  return (
    <div className="proposal" role="region" aria-label={label}>
      {showTranscript && proposal.transcript && (
        <p className="small muted">
          {transcriptLabel(proposal.via === "voice")} “{proposal.transcript}”
        </p>
      )}
      <p><strong>{question ?? proposal.preview.question}</strong></p>
      {proposal.preview.changes.length > 0 && (
        <table className="grid">
          <thead>
            {hi ? <tr><th>Kya</th><th>Abhi</th><th>Change ke baad</th></tr> : <tr><th>What</th><th>Now</th><th>After the change</th></tr>}
          </thead>
          <tbody>
            {proposal.preview.changes.map((c: PreviewChange, i: number) => (
              <tr key={i}>
                <td>{c.label}</td>
                <td>{show(c.before)}</td>
                <td>{show(c.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {proposal.reasons.length > 0 && (
        <ul className="small muted">
          {proposal.reasons.map((r) => <li key={r}>{r}</li>)}
        </ul>
      )}
      {check && showValue && (
        <p className="value-check">
          <label htmlFor={`value-${proposal.id}`}>
            {valueCheckLabel(check, lang)}
          </label>{" "}
          {numberPad ? (
            <NumberPad id={`value-${proposal.id}`} value={value} disabled={busy} lang={lang} onChange={setValue} />
          ) : (
            <input id={`value-${proposal.id}`} inputMode="decimal" maxLength={20} value={value} disabled={busy} onChange={(e) => setValue(e.target.value)} />
          )}
          <span className="small muted">{hi ? ` pehle ${check.before ?? "khaali ya padha nahi gaya"}` : ` was ${check.before ?? "not set or unreadable"}`}</span>
        </p>
      )}
      <p className="small muted">
        {hi
          ? `Abhi kuch bhi change nahi hua. ${new Date(proposal.expiresAt).toLocaleTimeString("en-IN")} tak decide kijiye.`
          : `Nothing has changed yet. Expires ${new Date(proposal.expiresAt).toLocaleTimeString("en-IN")} if not decided.`}
      </p>
      <div className="actions">
        <button className="btn primary" disabled={busy || (Boolean(check) && !value.trim())} onClick={() => onDecide(true, check ? value.trim() : undefined)}>{busy ? (hi ? "Ho raha hai…" : "Working…") : (confirmText ?? proposal.preview.confirmLabel)}</button>
        <button className="btn" disabled={busy} onClick={() => onDecide(false)}>{hi ? "Nahi, rehne dijiye" : "Don't apply"}</button>
      </div>
    </div>
  );
}

/**
 * Typed instructions to the assistant (D-021 action layer). The backend interprets
 * the text into a proposal, a clarification or "unsupported"; it never applies
 * anything without the employee's explicit confirmation. With `sendVoice`, a microphone
 * button records a short command; it is transcribed on the server (only when speech is
 * enabled there) and then goes through the same interpretation and confirmation. A spoken
 * or typed quantity/rate is only applied with the exact number the employee confirms (D-033).
 */
export function CommandAssistant({
  disabled,
  send,
  sendVoice,
  startRecording = startMicRecording,
  onNavigate,
  decide,
  onPendingChange,
  onProposalChange,
  resolveClarification,
  cancelClarification,
  closedProposalIds = [],
}: {
  disabled: boolean;
  /** POST /api/batches/:id/commands; `requestId` is reused when the same text is retried after a lost answer. */
  send: (text: string, requestId: string) => Promise<ActionOutcome>;
  /** Transcribes a recorded command on the server, then interprets it; omitted = no microphone button. */
  sendVoice?: (audio: Uint8Array) => Promise<ActionOutcome>;
  /** Microphone access (replaced in tests). */
  startRecording?: StartRecording;
  /** "Show documents that need review" etc. (D-046): the page navigates. */
  onNavigate?: (to: NavigationTarget, retailer?: string) => void;
  /**
   * Confirms or rejects on the server; `confirmedValue` is the number the employee checked.
   * Resolves with the proposal actually applied when it differs (a corrected number). Rejects with ApiError on failure.
   */
  decide: (proposal: Proposal, confirm: boolean, confirmedValue?: string) => Promise<Proposal | void>;
  onPendingChange?: (pending: boolean) => void;
  /** The proposal this box currently shows (null when none), so the page does not show it twice. */
  onProposalChange?: (proposal: Proposal | null) => void;
  /** Answers a clarification with the chosen candidate (OPEN-Q44); without it the employee retypes. */
  resolveClarification?: (clarificationId: string, candidateId: string) => Promise<ActionOutcome>;
  cancelClarification?: (clarificationId: string) => Promise<unknown>;
  /** Proposals the server has closed (expired/stale); their card is removed so no Apply button remains. */
  closedProposalIds?: string[];
}) {
  const [text, setText] = useState("");
  /** Development only: the last recording, offered for download exactly as it was sent. */
  const [lastAudio, setLastAudio] = useState<Uint8Array | null>(null);
  const [outcome, setOutcomeState] = useState<ActionOutcome | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** Key of a command whose answer never arrived; resending the same text reuses it (no second proposal). */
  const unanswered = useRef<{ text: string; requestId: string } | null>(null);
  const recorder = useRef<Recorder | null>(null);
  const [listening, setListening] = useState(false);
  /** Whether the answer on screen came from a recording (spoken) or the text box (typed), D-071. */
  const [spoken, setSpoken] = useState(false);
  useEffect(() => () => recorder.current?.cancel(), []);

  const setOutcome = (o: ActionOutcome | null) => {
    setOutcomeState(o);
    onPendingChange?.(o?.status === "proposal_created");
    onProposalChange?.(o?.status === "proposal_created" ? o.proposal : null);
    if (o?.status === "navigate") {
      if (o.retailer) onNavigate?.(o.to, o.retailer);
      else onNavigate?.(o.to);
    }
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const command = text.trim();
    setSpoken(false);
    const requestId = unanswered.current?.text === command ? unanswered.current.requestId : newRequestId();
    try {
      unanswered.current = null;
      setOutcome(await send(command, requestId));
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.code === "NETWORK") unanswered.current = { text: command, requestId };
      setOutcome(null);
      setError({ message: apiErr.message, code: apiErr.code });
    } finally {
      setBusy(false);
    }
  }

  async function startListening() {
    setError(null);
    setNotice(null);
    try {
      recorder.current = await startRecording(() => void stopListening());
      setListening(true);
    } catch (err) {
      setError({ message: startFailureMessage(err) }); // keeps the recorder's specific reason
    }
  }

  /** Discards the recording in progress; nothing is sent. */
  function cancelListening() {
    recorder.current?.cancel();
    recorder.current = null;
    setListening(false);
    setNotice("Recording discarded. Nothing was sent.");
  }

  async function stopListening() {
    const rec = recorder.current;
    if (!rec || !sendVoice) return;
    recorder.current = null;
    setListening(false);
    setSpoken(true);
    setBusy(true);
    try {
      const audio = await rec.stop();
      setLastAudio(audio); // development only: offered as "download to listen"
      setOutcome(await sendVoice(audio));
    } catch (err) {
      const apiErr = err as ApiError;
      setOutcome(null);
      setError({ message: apiErr.message, code: apiErr.code });
    } finally {
      setBusy(false);
    }
  }

  async function onDecide(proposal: Proposal, confirm: boolean, confirmedValue?: string) {
    setBusy(true);
    setError(null);
    try {
      const applied = (await decide(proposal, confirm, confirmedValue)) ?? proposal;
      setOutcome(null);
      setNotice(confirm ? `Applied: ${applied.preview.summary}` : "Not applied. Nothing was changed.");
      if (confirm) setText("");
    } catch (err) {
      const apiErr = err as ApiError;
      // A closed or stale proposal can never be applied any more; a network error may be retried.
      if (RELOAD_CODES.has(apiErr.code)) setOutcome(null);
      setError({ message: apiErr.message, code: apiErr.code });
    } finally {
      setBusy(false);
    }
  }

  const shownId = outcome?.status === "proposal_created" ? outcome.proposal.id : null;
  const closedKey = closedProposalIds.join(",");
  useEffect(() => {
    if (shownId && closedKey.split(",").includes(shownId)) setOutcome(null); // the page shows why it was not applied
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownId, closedKey]);

  /** Runs a follow-up step (answer or cancel a clarification) with the same error handling. */
  async function step(fn: () => Promise<ActionOutcome | null>, done?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setOutcome(await fn());
      if (done) setNotice(done);
    } catch (err) {
      const apiErr = err as ApiError;
      // A closed or stale question cannot be answered any more; a network error may be retried.
      if (RELOAD_CODES.has(apiErr.code) || apiErr.code === "CLARIFICATION_CLOSED") setOutcome(null);
      setError({ message: apiErr.message, code: apiErr.code });
    } finally {
      setBusy(false);
    }
  }

  const pending = outcome?.status === "proposal_created";
  const answerable = outcome?.status === "clarification_required" && outcome.clarificationId && resolveClarification;
  return (
    <div>
      <form className="command-form" onSubmit={submit}>
        <label htmlFor="command" className="visually-hidden">Instruction for the assistant</label>
        <input
          id="command"
          value={text}
          maxLength={500}
          disabled={disabled || busy || pending || listening}
          placeholder="e.g. change the Maggi quantity for Sharma Store to 12"
          onChange={(e) => setText(e.target.value)}
        />
        <button className="btn" type="submit" disabled={disabled || busy || pending || !text.trim()}>
          {busy && !pending ? "Checking…" : "Propose change"}
        </button>
        {sendVoice && !listening && (
          <button className="btn" type="button" disabled={disabled || busy || pending} onClick={startListening}>
            Speak
          </button>
        )}
        {listening && (
          <>
            <button className="btn primary" type="button" onClick={() => void stopListening()}>Stop and send</button>
            <button className="btn link" type="button" onClick={cancelListening}>Discard</button>
          </>
        )}
      </form>
      {listening && <p className="small" role="status">Listening… (stops after {MAX_RECORDING_MS / 1000} s)</p>}
      {!listening && <DevRecordingLink audio={lastAudio} />}
      <p className="small muted">
        English, fixed phrasings: change / set …, move … to …, remove …, add …. Click a line first to say “this product”.
        {sendVoice ? " Speaking works only when speech is turned on for this installation." : ""}
      </p>
      {error && <ErrorNote error={error} />}
      {notice && <div className="banner ok" role="status">{notice}</div>}
      {outcome?.status === "proposal_created" && (
        <ProposalCard key={outcome.proposal.id} proposal={outcome.proposal} busy={busy} onDecide={(c, v) => onDecide(outcome.proposal, c, v)} />
      )}
      {outcome?.status === "answer" && (
        <div className="banner info" role="status">
          {outcome.message}
          {outcome.items.length > 0 && (
            <ul className="small">
              {outcome.items.map((item, i) => <li key={i}>{item.message}</li>)}
            </ul>
          )}
          {/* "Show all the data" / "who ordered how much" (D-067): read-only, one table per retailer. */}
          {outcome.table?.map((t, i) => (
            <table key={i} className="grid answer-table" aria-label={t.retailer}>
              <caption>{t.retailer}</caption>
              <thead>
                <tr>
                  <th>{outcome.query === "quantities_by_retailer" ? "Lines" : "Product"}</th>
                  <th className="num">{outcome.query === "quantities_by_retailer" ? "Total" : "Quantity"}</th>
                  <th>Unit</th>
                </tr>
              </thead>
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
      {outcome?.status === "navigate" && (
        <div className="banner info" role="status">
          {outcome.transcript && <div className="small">{transcriptLabel(spoken)} “{outcome.transcript}”</div>}
          {outcome.to === "needs_review" ? "Showing the documents that need review." : outcome.to === "documents" ? "Showing all documents." : "Opening the upload screen."}
        </div>
      )}
      {outcome?.status === "approval_requested" && (
        <div className="banner warning" role="status">
          {outcome.message}
          <span className="hint">Nothing was approved. Use the approval button on this page after checking the orders.</span>
        </div>
      )}
      {outcome?.status === "clarification_required" && answerable && (
        <div className="banner warning" role="status">
          <div>I understood: <strong>{outcome.understood}</strong></div>
          {outcome.message}
          <div className="actions" role="group" aria-label="Choose one">
            {outcome.candidates.map((c) => (
              <button key={c.id} className="btn" disabled={busy} onClick={() => step(() => resolveClarification!(outcome.clarificationId!, c.id))}>
                {c.label}
              </button>
            ))}
            {cancelClarification && (
              <button className="btn link" disabled={busy} onClick={() => step(async () => (await cancelClarification(outcome.clarificationId!), null), "Cancelled. Nothing was changed.")}>
                Cancel instruction
              </button>
            )}
          </div>
          <span className="hint">Nothing has changed. Choosing an option prepares the change for your confirmation.</span>
        </div>
      )}
      {outcome?.status === "clarification_required" && !answerable && (
        <div className="banner warning" role="status">
          {outcome.understood && <div>I understood: <strong>{outcome.understood}</strong></div>}
          {outcome.message}
          {outcome.candidates.length > 0 && (
            <ul className="small">
              {outcome.candidates.map((c) => <li key={c.id}>{c.label}</li>)}
            </ul>
          )}
          <span className="hint">Nothing was changed. Type the instruction again using the exact name.</span>
        </div>
      )}
      {outcome?.status === "unsupported" && (
        <div className="banner warning" role="status">
          {outcome.transcript && <div className="small">{transcriptLabel(spoken)} “{outcome.transcript}”</div>}
          {outcome.reason}
          <span className="hint">{/Nothing was changed/.test(outcome.reason) ? "" : "Nothing was changed. "}You can also edit the value directly in the review table.</span>
        </div>
      )}
    </div>
  );
}

const CLOSED_REASON: Record<string, string> = {
  expired: "it expired before it was decided",
  superseded: "the document changed after it was proposed",
};

/**
 * Proposals restored from the server after a page reload (OPEN-Q45). Each is still
 * undecided: it is applied only if the employee confirms it, and the server re-checks
 * expiry, revision and state at that moment. Proposals that closed in the meantime
 * are listed separately as not applied.
 */
export function WaitingProposals({
  proposals,
  closed,
  busy,
  onDecide,
  onDismissClosed,
  numberPad = false,
}: {
  proposals: Proposal[];
  closed: Proposal[];
  busy: boolean;
  onDecide: (proposal: Proposal, confirm: boolean, confirmedValue?: string) => void;
  onDismissClosed: () => void;
  /** Voice-first screen (D-078): digit buttons instead of a text box for the exact-number check. */
  numberPad?: boolean;
}) {
  if (proposals.length === 0 && closed.length === 0) return null;
  return (
    <>
      {closed.length > 0 && (
        <div className="banner warning" role="status">
          <strong>Not applied:</strong>
          <ul className="small">
            {closed.map((p) => (
              <li key={p.id}>
                {p.preview.question} — {CLOSED_REASON[p.status] ?? p.status}. Nothing was changed.
              </li>
            ))}
          </ul>
          <button className="btn link" onClick={onDismissClosed}>Dismiss</button>
        </div>
      )}
      {proposals.length > 0 && (
        <section className="panel" aria-labelledby="waiting-h">
          <h2 id="waiting-h">Changes waiting for your decision ({proposals.length})</h2>
          <p className="small muted">You proposed these earlier. Nothing has been applied; each one is checked again when you decide.</p>
          {proposals.map((p) => (
            <ProposalCard key={p.id} proposal={p} busy={busy} label={`Waiting change: ${p.preview.summary}`} numberPad={numberPad} onDecide={(c, v) => onDecide(p, c, v)} />
          ))}
        </section>
      )}
    </>
  );
}
