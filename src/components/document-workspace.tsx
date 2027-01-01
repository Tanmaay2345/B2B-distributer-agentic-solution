"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, STATUS_LABEL, api, newRequestId, postJson } from "@/components/api";
import { POLL_TIMEOUT_MS, isFatalPollError, isNotOlder, startStatusPoller, type ConnectionState, type StatusPoller } from "@/components/status-poller";
import { ActivityPanel } from "@/components/activity";
import { ErrorNote, WaitingProposals } from "@/components/assistant";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { withDemoPass } from "@/components/demo-pass";
import { AgentPanel, IssuesPanel, OrderForms, ReviewEditor } from "@/components/review";
import { StatusStepper } from "@/components/status";
import { feedbackCells, type FeedbackCell, type FeedbackCells } from "@/components/row-feedback";
import { RELOAD_CODES } from "@/components/workflow";
import { navigationHref } from "@/components/workspace-command";
import { placedRetailers } from "@/domain/integration";
import { AgentActivity } from "@/components/agent-activity";
import { AgentApplying, AgentReading, AgentReviewing, AgentStopped, AgentTitle } from "@/components/agent-table";
import { VoiceStage } from "@/components/voice-stage";
import { IDLE_SCENE, type VoiceScene } from "@/components/voice-scene";
import { IntegrationResult, PlacementQuestionCard, UnderstoodCard, useIntegrationFlow } from "@/components/integration-flow";
import { nextQuestion, type PlacementChoice } from "@/domain/integration";
import type { Proposal, Transcription } from "@/domain/actions";
import type { ReviewOp } from "@/domain/review";
import type { AuditEvent, Batch } from "@/domain/types";
import type { ActionOutcome, BatchView, DocumentCommandOutcome, ProposalDecision, WorkspaceData } from "@/server/service";
import type { ReplyLanguage } from "@/server/voice/language";
import type { Carry } from "@/server/voice/understand";
import { DOCUMENTS_HREF, documentHref } from "@/components/opening";
import { ConversationPanel, type HeardLanguage, type LanguageExtra } from "@/components/conversation";
import { openMicrophoneFromClick } from "@/components/microphone-permission";
import { WORKING_ON, type FocusTarget, type Lang } from "@/components/conversation-text";
import { fieldAnchor } from "@/components/review";
import { NarrationControl, narrationLanguage, serviceSpeaker, useAsk, useNarration } from "@/components/narrator";
import { existingDocumentNotice } from "@/domain/narration";
import { invoiceDateCheck } from "@/domain/file-match";

const NO_EVENTS: never[] = [];

/** Invoice number, date and total for a bill Claude added. Normal slips keep these in the notes only when the reader found them. */
function InvoiceSummary({ notes, date }: { notes: string[]; date: string | null }) {
  const value = (prefix: string) => notes.find((note) => note.startsWith(prefix))?.slice(prefix.length).trim() || null;
  const number = value("Invoice number: ");
  const invoiceDate = date ?? value("Invoice date: ");
  const total = value("Total: ");
  if (!number && !invoiceDate && !total) return null;
  return (
    <p className="small" data-invoice-summary>
      {number && <>Invoice {number}</>}
      {invoiceDate && <> · Date {invoiceDate}</>}
      {total && <> · Total {total}</>}
    </p>
  );
}
/** Refresh while the document is being read. An "uploaded" document is not being read (uploads do not start reading). */
const POLL_STATUSES = new Set(["extracting"]);
/** When the reading on screen was claimed (D-109): steps move `updatedAt` on, so a slow reading is measured from here. */
const readingSince = (batch: Batch) => batch.extraction?.progress?.since ?? batch.updatedAt;

/**
 * One document's retailer-wise tables with editing, typed and spoken commands, confirmation, undo and activity (D-074).
 * Shown by Retailers for the latest document, and at /retailers/documents/:id for any document opened from Documents.
 * `mode="conversation"` (D-075, /assistant/documents/:id) puts the voice assistant over the same tables (D-090);
 * every other part — proposals, confirmation, approval, undo, activity — is the same code.
 * `integrating` (D-083, right after an upload) shows the document being understood and organised into these tables.
 */
export function DocumentWorkspace({ id, mode = "review", integrating = false, jobId = null, existing = null, initial }: { id: string; mode?: "review" | "conversation"; integrating?: boolean; jobId?: string | null; existing?: "duplicate" | "lost_answer" | null; initial?: WorkspaceData }) {
  const router = useRouter();
  const base = `/api/batches/${id}`;
  // Kept from the first render: the page drops its URL parameters once the steps have played (onDone below).
  const [arrivedExisting] = useState(existing);
  const [view, setView] = useState<BatchView | null>(initial?.view ?? null);
  // D-125: spoken progress from the server's events; it keeps running when the page moves on, to say the ending once.
  // D-126: the assistant's voice when the server has one (Gnani), the browser's otherwise.
  const [speaker] = useState(() => serviceSpeaker());
  // Right after an upload the Retailer page is where the reading is followed: the voice starts by itself (see autoStart).
  // 2026-11-23: only a reading under way or just ended is news; the recorded history of an older reading is never spoken.
  const narration = useNarration({ documentId: id, events: view?.progressLive ? view.progress : NO_EVENTS, speaker, autoStart: integrating });
  // D-149: opened for a file already stored, the voice says so once (this tab), before anything else it says.
  useEffect(() => {
    if (!arrivedExisting || !narration.on) return;
    const key = `existing-notice:${id}`;
    try {
      if (window.sessionStorage.getItem(key) === "1") return;
      window.sessionStorage.setItem(key, "1");
    } catch {
      // blocked storage: at worst said again after a reload
    }
    const lang = narrationLanguage();
    void narration.say(existingDocumentNotice(arrivedExisting, lang), lang);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per arrival: `say` changes identity with the speaker only
  }, [arrivedExisting, narration.on, id]);
  // D-127: questions while it is processed — transcribed like a command, answered from the stored progress (read-only).
  const asking = useAsk(narration, {
    transcribe: async (audio) => {
      const t = await transcribe(audio);
      return { transcript: t.transcript, language: t.heardLanguage?.language };
    },
    ask: (text, lastLanguage) => postJson<{ text: string; lang: "hinglish" | "hi" | "en" }>(`${base}/progress/questions`, { text, ...(lastLanguage && ["en", "hi", "hinglish", "pa", "pa-en"].includes(lastLanguage) ? { lastLanguage } : {}) }),
  });
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  /** Append-only audit trail (null until loaded, or when it could not be loaded). */
  const [audit, setAudit] = useState<AuditEvent[] | null>(initial?.events ?? null);
  /** The status and revision the proposals and audit trail on screen belong to: they are reloaded only when these move on. */
  const opened = useRef(initial ? `${initial.view.batch.status}:${initial.view.batch.revision}` : "");
  /** True while a typed-command proposal awaits the employee's decision (approval waits for it). */
  const [commandPending, setCommandPending] = useState(false);
  /** The proposal the assistant box is showing (not repeated in the waiting list). */
  const [assistantProposal, setAssistantProposal] = useState<Proposal | null>(null);
  /** The caller's undecided proposals stored on the server (restored after a reload, OPEN-Q45). */
  const [waiting, setWaiting] = useState<Proposal[]>(initial?.proposals ?? []);
  /** Proposals decided or found closed in this page; a decision is final, so they never wait again. */
  const decidedIds = useRef(new Set<string>());
  /** Proposals that expired or went stale since they were made (told once, not applied). */
  const [closedProposals, setClosedProposals] = useState<Proposal[]>(initial?.closed ?? []);
  /** Rows changed by the last applied proposal, valid for the revision it produced [Figma 442:1571–442:2028]. */
  const [applied, setApplied] = useState<{ cells: FeedbackCells; revision: number; proposalId: string } | null>(null);
  /**
   * A decided or closed proposal leaves the waiting list at once, so its cells are not outlined until the
   * next (slow) reload of the list (D-055).
   */
  const forgetWaiting = (...ids: string[]) => {
    for (const i of ids) decidedIds.current.add(i); // a list request already in flight must not bring them back
    setWaiting((w) => w.filter((p) => !ids.includes(p.id)));
  };
  /** Only a decision the server reports as applied (saved) starts the sweep (D-055). */
  const markApplied = (decision: { status: string; proposal: Proposal; view?: BatchView }, asked?: Proposal) => {
    if (decision.status === "applied" || decision.status === "rejected") forgetWaiting(decision.proposal.id, ...(asked ? [asked.id] : []));
    if (decision.status === "applied" && decision.proposal.appliedRevision !== null) {
      setApplied({ cells: feedbackCells([decision.proposal], decision.view?.batch.review ?? view?.batch.review ?? null), revision: decision.proposal.appliedRevision, proposalId: decision.proposal.id });
    }
  };
  /** Conversation mode (D-075): the retailer/line the assistant is working on, and cells it points out. */
  const [focus, setFocus] = useState<FocusTarget | null>(null);
  /** Which voice reads the assistant's replies (D-076): a speech service ("gnani", "mock") or the browser's own. */
  const [speechOutput, setSpeechOutput] = useState<string>("browser");
  /** Whether speech recognition is on here (null until known): the voice screen needs it to listen. */
  const [voiceEnabled, setVoiceEnabled] = useState<boolean | null>(null);
  /** The Assistant button on Retailers (D-097): the same voice mode as the Voice Assistant, over the same tables, except that here nothing saves without a confirmation. */
  const [assistantOpen, setAssistantOpen] = useState(false);
  /**
   * Opening the assistant asks the browser for the microphone in this click (D-106), so the prompt is the browser's own;
   * the panel then waits for that answer and records from the microphone it opened. Not where voice is known to be off.
   */
  const toggleAssistant = () => {
    if (!assistantOpen && voiceEnabled !== false) openMicrophoneFromClick();
    setAssistantOpen((open) => !open);
  };
  const voiceOn = mode === "conversation" || assistantOpen;
  const [convoLang, setConvoLang] = useState<Lang>("hinglish");
  useEffect(() => {
    if (!voiceOn) return;
    api<{ speechOutput?: string; enabled?: boolean }>("/api/voice/transcriptions").then(
      (v) => {
        setSpeechOutput(v.speechOutput ?? "browser");
        setVoiceEnabled(v.enabled !== false);
      },
      () => {
        setSpeechOutput("browser");
        setVoiceEnabled(true); // unknown: let the microphone try; a refusal is shown with retry
      },
    );
  }, [voiceOn]);
  /** Reply text, in its language → audio from the server's speech service; null (browser voice) when it is off or fails. */
  const speakReply = async (text: string, language?: ReplyLanguage) => {
    const r = await fetch("/api/voice/speech", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, ...(language ? { language } : {}) }) });
    return r.ok ? { audio: await r.blob(), fallback: r.headers.get("X-Speech-Fallback") === "1" } : null;
  };
  const [attention, setAttention] = useState<FocusTarget[]>([]);
  /** What the voice assistant is really doing, shown on the tables (D-090). */
  const [scene, setScene] = useState<VoiceScene>(IDLE_SCENE);
  useEffect(() => {
    if (!focus) return;
    const anchor = focus.rowId ? fieldAnchor(focus.rowId, focus.field === "deliveryOrInstructions" ? undefined : focus.field) : focus.groupId ? fieldAnchor(focus.groupId, focus.field) : null;
    const line = (anchor ? document.getElementById(anchor) : null) ?? (focus.groupId ? document.getElementById(fieldAnchor(focus.groupId)) : null);
    const heading = focus.heading && focus.groupId ? document.getElementById(fieldAnchor(focus.groupId, "retailerName")) : null;
    const el = heading?.getClientRects?.().length ? heading : line; // one retailer's heading is hidden
    // On the Voice Assistant the button and card are docked low, so the line goes to the top, where they cannot cover it.
    // On a phone the table scrolls sideways, so the cell itself is brought into view.
    el?.scrollIntoView?.({ block: voiceOn ? "start" : "center", inline: voiceOn ? "center" : "nearest", behavior: "smooth" });
  }, [focus, voiceOn]);
  // The "working on" marker stays while the sweep plays on the saved change, then clears.
  useEffect(() => {
    if (!applied) return;
    const t = setTimeout(() => setFocus(null), 6000);
    return () => clearTimeout(t);
  }, [applied]);
  /** Line the employee last clicked or focused; commands can call it "this product". */
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [correcting, setCorrecting] = useState(false);
  /** A destructive edit waiting for the employee's decision in the in-page dialog. */
  const [pending, setPending] = useState<Proposal | null>(null);
  const [askCancelUpload, setAskCancelUpload] = useState(false);
  /**
   * Idempotency keys of edits whose answer never arrived, by edit + revision: retrying the same
   * edit reuses its key, so the server replays instead of applying it twice (requestId).
   */
  const editKeys = useRef(new Map<string, string>());
  /** Control that opened a confirmation, so keyboard focus can return to it afterwards. */
  const trigger = useRef<HTMLElement | null>(null);
  const flow = useIntegrationFlow({
    id,
    // 2026-11-23: the agent motion plays only for a reading the agents really run. Not for a document read by the
    // single-step reader (no job, no agent steps), and not for a duplicate upload, which reads nothing again.
    enabled: mode !== "conversation" && view?.workflow !== "legacy" && !arrivedExisting,
    requested: integrating,
    status: view?.batch.status,
    stuck: view?.canRetryExtraction,
    review: view?.batch.review ?? null,
    readAt: view?.batch.extraction?.completedAt ?? undefined,
    onDone: () => router.replace(documentHref(id), { scroll: false }), // a reload shows the tables, not the steps again
  });
  const dialogOpen = Boolean(pending) || askCancelUpload;
  useEffect(() => {
    if (dialogOpen || busy || !trigger.current) return;
    const el = trigger.current;
    trigger.current = null;
    // If the control is gone (e.g. its line was deleted), continue from the review heading.
    (document.contains(el) ? el : document.getElementById("review-h"))?.focus();
  }, [dialogOpen, busy]);

  const load = useCallback(async () => {
    try {
      setView(await api<BatchView>(base));
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, [base]);

  // One request opens the screen: the document, its open proposals and its audit trail together (D-087).
  useEffect(() => {
    if (initial) return;
    api<WorkspaceData>(`${base}/workspace`).then(
      (w) => {
        opened.current = `${w.view.batch.status}:${w.view.batch.revision}`;
        setView(w.view);
        setWaiting(w.proposals.filter((p) => !decidedIds.current.has(p.id)));
        if (w.closed.length) setClosedProposals((prev) => [...prev, ...w.closed.filter((c) => !prev.some((p) => p.id === c.id))]);
        setAudit(w.events);
      },
      (e: ApiError) => setError({ message: e.message, code: e.code }),
    );
  }, [base, initial]);

  const loadProposals = useCallback(async () => {
    try {
      const r = await api<{ proposals: Proposal[]; closed: Proposal[] }>(`${base}/proposals`);
      setWaiting(r.proposals.filter((p) => !decidedIds.current.has(p.id)));
      if (r.closed.length) setClosedProposals((prev) => [...prev, ...r.closed.filter((c) => !prev.some((p) => p.id === c.id))]);
    } catch {
      setWaiting([]); // nothing can be decided from a list that could not be loaded
    }
  }, [base]);

  const status = view?.batch.status;
  const revision = view?.batch.revision;
  // Proposals and the audit trail change with every revision or status change; reload them then, together.
  useEffect(() => {
    if (status === undefined || opened.current === `${status}:${revision}`) return;
    opened.current = `${status}:${revision}`;
    loadProposals();
    api<{ events: AuditEvent[] }>(`${base}/audit`).then((r) => setAudit(r.events), () => setAudit(null));
  }, [base, status, revision, loadProposals]);
  /**
   * Status checks while the server reads the document (D-112): one request at a time, each with its own 8 s timeout; a
   * check that does not answer is cancelled and sent again at once, repeated failures back off, and checking resumes
   * as soon as the network is back. A failed check only says the server could not be reached: the reading carries on
   * there, so the page never shows the document as failed or done until the server itself says so.
   */
  const [connection, setConnection] = useState<ConnectionState | null>(null);
  const unreachable = (connection?.failures ?? 0) >= 2; // one lost check is retried at once, without alarming anyone
  const poller = useRef<StatusPoller | null>(null);
  useEffect(() => {
    if (!status || !POLL_STATUSES.has(status)) return;
    const p = startStatusPoller<BatchView>(base, {
      fetchOnce: (signal) => api<BatchView>(base, { signal }, POLL_TIMEOUT_MS), // its own request: never joins a stalled one
      isTerminal: (v) => !POLL_STATUSES.has(v.batch.status),
      onValue: (v) => setView((prev) => (isNotOlder(prev?.batch, v.batch) ? v : prev)),
      onConnection: setConnection,
      isFatal: (e) => isFatalPollError((e as ApiError).code), // checking again cannot help
      onFatal: (e) => setError({ message: (e as ApiError).message, code: (e as ApiError).code }),
    });
    poller.current = p;
    return () => {
      p.stop();
      if (poller.current === p) poller.current = null;
      setConnection(null);
    };
  }, [status, base]);

  /** Message from the server when reading would use a paid external service (asked before anything is read). */
  const [paidAsk, setPaidAsk] = useState<string | null>(null);
  /**
   * "Read document" / "Retry extraction" (D-045): only on this explicit action. The server claims the
   * document before answering; a paid reader is used only after the employee confirms in the dialog.
   */
  const readDocument = (allowPaid = false) =>
    act(async () => {
      try {
        await withDemoPass(() => postJson(`${base}/extract`, allowPaid ? { allowPaid: true } : {}));
        setPaidAsk(null);
      } catch (e) {
        if ((e as ApiError).code !== "PAID_CONFIRMATION_REQUIRED") {
          // A confirmed read that is refused (e.g. tried too often today) closes the question: the refusal is shown on
          // the page, not behind a dialog still asking (Production, 2026-11-15).
          setPaidAsk(null);
          throw e;
        }
        setPaidAsk((e as ApiError).message); // nothing was read
      }
      return api<BatchView>(base);
    });

  /** Runs an action; on concurrency conflicts reloads so the user sees the current truth. */
  async function act(fn: () => Promise<BatchView>, rethrow = false) {
    if (running.current) return; // a second click before the first has answered is not a second action
    running.current = true;
    // The button pressed shows it is working straight away; the server's answer decides what happens next.
    const pressed = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    pressed?.setAttribute("aria-busy", "true");
    setBusy(true);
    setError(null);
    try {
      setView(await fn());
    } catch (e) {
      const err = e as ApiError;
      if (RELOAD_CODES.has(err.code)) await load();
      if (rethrow && err.code === "INVALID_EDIT") throw err; // shown inline next to the field
      setError({ message: err.message, code: err.code });
      if (rethrow) throw err;
    } finally {
      running.current = false;
      pressed?.removeAttribute("aria-busy");
      setBusy(false);
    }
  }

  /**
   * Field edits apply immediately. Destructive edits (delete/move line, remove retailer)
   * come back as a server-side proposal that must be confirmed (D-021, P-016).
   */
  const runOp = (op: ReviewOp) => {
    trigger.current = document.activeElement as HTMLElement | null;
    const expectedRevision = view!.batch.revision;
    const key = JSON.stringify([op, expectedRevision]);
    const requestId = editKeys.current.get(key) ?? newRequestId();
    editKeys.current.set(key, requestId);
    return act(async () => {
      let result;
      try {
        result = await postJson<BatchView | { status: "proposal_created"; proposal: Proposal }>(`${base}/edits`, { op, expectedRevision, requestId });
      } catch (e) {
        if ((e as ApiError).code !== "NETWORK") editKeys.current.delete(key); // the server answered: a retry is a new request
        throw e;
      }
      editKeys.current.delete(key);
      if (!("status" in result && result.status === "proposal_created")) return result as BatchView;
      setPending(result.proposal); // nothing has changed yet; the in-page dialog asks first
      return view!;
    }, true);
  };

  /**
   * Confirms or rejects one proposal on the server. A spoken/typed quantity or rate is only
   * applied with the exact number the employee checked (D-033): a different number first
   * becomes a corrected proposal (validated on the server), which is confirmed with it.
   */
  const settle = async (proposal: Proposal, confirmChange: boolean, confirmedValue?: string, language?: LanguageExtra) => {
    if (!confirmChange) return postJson<ProposalDecision>(`${base}/proposals/${proposal.id}/reject`, { ...language });
    let target = proposal;
    const check = proposal.valueCheck;
    if (check && confirmedValue !== undefined && Number(confirmedValue) !== Number(check.value)) {
      const corrected = await postJson<ActionOutcome>(`${base}/proposals/${proposal.id}/correct`, { value: confirmedValue });
      if (corrected.status !== "proposal_created") throw new ApiError("VALIDATION_FAILED", "The correction could not be prepared. Nothing was changed.");
      target = corrected.proposal; // the old proposal is superseded on the server
    }
    return postJson<ProposalDecision>(`${base}/proposals/${target.id}/confirm`, { ...(target.valueCheck ? { confirmedValue } : {}), ...language });
  };

  /** Commands refer to the selected line as "this product" (validated on the server). */
  const commandContext = () => (focusedRowId ? { focusedRowId } : undefined);
  /** D-156: one conversation id for this page, and the browser's timezone ("aaj" is the person's day). */
  const [conversationId] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join(""));
  const voiceUploadContext = () => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { conversationId, ...(timeZone ? { timeZone } : {}) };
  };
  const trackFocus = (e: React.SyntheticEvent) => {
    const row = (e.target as HTMLElement).closest?.("[data-row-id]");
    if (row) setFocusedRowId(row.getAttribute("data-row-id"));
  };

  /** Recorded command: transcribed on the server (refused when speech is off), then interpreted like typed text. */
  /** `requestId` is reused when the same recording or transcription is retried, so the server replays it (no second charge or proposal). */
  const transcribe = async (audio: Uint8Array, requestId = newRequestId(), prefix?: string) => {
    const form = new FormData();
    form.append("audio", new Blob([audio as BlobPart], { type: "audio/wav" }), "command.wav");
    form.append("requestId", requestId);
    form.append("batchId", id);
    // The words of earlier parts of the same spoken command: the answer says whether all of it is complete (D-081).
    if (prefix) form.append("prefix", prefix);
    const r = await withDemoPass(() => api<{ transcription: Transcription; complete?: boolean; language?: HeardLanguage }>("/api/voice/transcriptions", { method: "POST", body: form }));
    return { ...r.transcription, complete: r.complete ?? null, heardLanguage: r.language };
  };
  /** Voice-first (D-079): a clear change comes back already applied — the table and its sweep update like a confirmation. */
  const settleApplied = <T extends DocumentCommandOutcome>(o: T): T => {
    if (o.status === "applied") {
      markApplied({ status: "applied", proposal: o.proposal, view: o.view });
      setView(o.view);
      loadProposals();
    }
    return o;
  };
  const conversation = voiceOn;
  const interpret = (transcriptionId: string | string[], requestId = newRequestId(), extra?: { carry?: Carry; offered?: string[] } & LanguageExtra) =>
    postJson<DocumentCommandOutcome>(`${base}/commands`, {
      // A command spoken with pauses arrives in parts (D-081): all of them, read as one sentence.
      ...(Array.isArray(transcriptionId) ? { transcriptionIds: transcriptionId } : { transcriptionId }),
      requestId,
      ...(conversation ? { directApply: true } : {}),
      ...(assistantOpen ? { confirmFirst: true } : {}),
      // D-156: always a context now: a spoken upload or search needs the conversation and the person's timezone.
      context: { ...commandContext(), ...voiceUploadContext(), ...(extra?.carry ? { carry: extra.carry } : {}), ...(extra?.lastLanguage ? { lastLanguage: extra.lastLanguage } : {}), ...(extra?.offered ? { offered: extra.offered } : {}) },
    }).then(settleApplied);
  const voiceCommand = (text: string, extra?: { carry?: Carry; chosenValue?: string; requestId?: string } & LanguageExtra) => {
    const { requestId = newRequestId(), ...rest } = extra ?? {};
    const context = { ...rest, tapped: true }; // this path is only ever a button: nothing was spoken
    return postJson<DocumentCommandOutcome>(`${base}/commands`, { text, requestId, directApply: true, ...(assistantOpen ? { confirmFirst: true } : {}), context: { ...commandContext(), ...context } }).then(settleApplied);
  };
  const resolveClarification = async (clarificationId: string, candidateId: string, language?: LanguageExtra) => {
    try {
      return settleApplied(await postJson<ActionOutcome>(`${base}/clarifications/${clarificationId}/resolve`, { candidateId, ...(voiceOn ? { directApply: true } : {}), ...(assistantOpen ? { applyResolved: true } : {}), ...language }));
    } catch (e) {
      if (RELOAD_CODES.has((e as ApiError).code)) await load();
      throw e;
    }
  };
  const cancelClarification = (clarificationId: string) => postJson(`${base}/clarifications/${clarificationId}/cancel`, {});

  /** The employee's answer to where part of the document belongs (D-083). */
  const [placementAnswered, setPlacementAnswered] = useState(false);
  const answerPlacement = (target: string | null, choice: PlacementChoice) =>
    act(async () => {
      const next = await postJson<BatchView>(`${base}/placement`, { target, choice, expectedRevision: view!.batch.revision });
      setPlacementAnswered(true); // the completion state then says what the answer settled
      return next;
    });

  /** Applies (confirm) or discards (cancel) the pending proposal on the server. */
  const decide = (confirmChange: boolean) => {
    const proposal = pending;
    if (!proposal) return;
    return act(async () => {
      try {
        const decision = await postJson<ProposalDecision>(`${base}/proposals/${proposal.id}/${confirmChange ? "confirm" : "reject"}`, {});
        markApplied(decision, proposal);
        return decision.view;
      } finally {
        setPending(null);
        loadProposals();
      }
    });
  };

  /** Applies or discards a proposal restored from the server; the server re-checks it first. */
  const decideWaiting = (proposal: Proposal, confirmChange: boolean, confirmedValue?: string) =>
    act(async () => {
      try {
        const decision = await settle(proposal, confirmChange, confirmedValue);
        markApplied(decision, proposal);
        return decision.view;
      } finally {
        loadProposals();
      }
    });

  /** Asks the server for a revert proposal; it is applied only if confirmed in the dialog. */
  const proposeRevert = (event: AuditEvent) => {
    trigger.current = document.activeElement as HTMLElement | null;
    return act(async () => {
      const outcome = await postJson<ActionOutcome>(`${base}/audit/${event.id}/revert`, {});
      if (outcome.status === "proposal_created") setPending(outcome.proposal);
      return view!;
    });
  };

  /** Typed-command proposals: confirm/reject on the server; reload when the page may be out of date. */
  const decideCommand = async (proposal: Proposal, confirmChange: boolean, confirmedValue?: string, language?: LanguageExtra) => {
    try {
      const decision = await settle(proposal, confirmChange, confirmedValue, language);
      markApplied(decision, proposal);
      setView(decision.view);
      // The corrected proposal when the number was changed, with the reply in the command's language (D-082).
      return decision.reply ? { ...decision.proposal, reply: decision.reply } : decision.proposal;
    } catch (e) {
      if ((e as ApiError).code === "PROPOSAL_CLOSED" || (e as ApiError).code === "STALE_PROPOSAL") forgetWaiting(proposal.id);
      if (RELOAD_CODES.has((e as ApiError).code)) await load();
      throw e;
    } finally {
      loadProposals();
    }
  };

  if (!view) {
    return error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>;
  }

  const { batch, issues, proposed, orders, metrics } = view;
  const isPdf = batch.document.mimeType === "application/pdf";
  const manual = batch.edits.some((e) => e.action === "manual_entry_started");
  const restored = waiting.filter((p) => p.id !== assistantProposal?.id && p.id !== pending?.id);
  const undecided = commandPending || restored.length > 0;
  const reviewing = batch.status === "in_review";
  /**
   * 2026-11-23: what the agents recorded for this reading (its job's steps, from the database), on any later visit: after
   * a reload, on an older document, and opened for a duplicate upload (open then, since that is why the page was shown).
   */
  const agentHistory =
    view?.workflow === "agents" && view.progress.length > 0 ? (
      <details className="panel" open={Boolean(arrivedExisting)} data-agent-history>
        <summary>{arrivedExisting ? "What the agents did when this document was first read" : "What the agents did when this document was read"}</summary>
        <AgentActivity events={view.progress} />
      </details>
    ) : null;
  /**
   * D-153: a document found by a voice request for a day ("aaj ka retailer invoice"): the invoice date the reader found
   * in the document, against the day asked for. File dates were only used to find it; this is the real check.
   */
  const askedDate = (() => {
    const up = audit?.find((e) => e.action === "document_uploaded");
    const a = (up?.after as { askedDate?: { from?: unknown; to?: unknown } } | null | undefined)?.askedDate;
    return a && typeof a.from === "string" && typeof a.to === "string" ? { from: a.from, to: a.to } : null;
  })();
  const dateCheck = reviewing ? invoiceDateCheck(askedDate, batch.review?.understanding?.documentDate ?? null) : null;
  const shortDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const asked = askedDate ? (askedDate.from === askedDate.to ? shortDay(askedDate.from) : `${shortDay(askedDate.from)} – ${shortDay(askedDate.to)}`) : "";
  const dateNote = dateCheck ? (
    <p className={`banner ${dateCheck.status === "matches" ? "ok" : "warning"}`} role="status" data-invoice-date-check={dateCheck.status}>
      {dateCheck.status === "matches"
        ? `The invoice date in this document (${shortDay(dateCheck.day!)}) matches the date you asked for.`
        : dateCheck.status === "differs"
          ? `You asked for the invoice of ${asked}, but this document's own date is ${shortDay(dateCheck.day!)}. Check it before approving.`
          : `You asked for the invoice of ${asked}; the reader could not find a date in this document. Check it before approving.`}
    </p>
  ) : null;
  /** A reading without a job: said plainly, and no agent is shown (none ran). */
  const legacyNote =
    view?.workflow === "legacy" && (integrating || Boolean(arrivedExisting) || batch.status === "extracting") ? (
      <p className="banner info" role="status" data-legacy-reader>
        This document {batch.status === "extracting" ? "is being read" : "was read"} by the standard single-step reader, not the agent workflow, so no agent steps {batch.status === "extracting" ? "are" : "were"} recorded for it.
      </p>
    ) : null;
  const agentApplying = flow.phase === "applying" || flow.phase === "finishing";
  /** Acts 1 and 2 and a stopped reading (D-109): the agent has the page, nothing else is shown or asked. */
  const agentProcessing = flow.phase === "reading" || flow.phase === "processed" || flow.phase === "reviewing" || flow.phase === "failed";
  const question = nextQuestion(batch.review);
  /** Says plainly that the values are a test answer key or sample data, not an AI reading (D-014). */
  const demoNotice = batch.extraction?.demo ? (
    <div className="banner warning" role="note">
      {batch.extraction.provider === "synthetic"
        ? (reviewing ? "Synthetic test mode: the values above are this test slip's answer key, not an AI reading of the image." : "Synthetic test mode: the values below are this test slip's answer key, not an AI reading of the image.")
        : (reviewing ? "Demo mode: the values above are built-in sample data, not read from your file." : "Demo mode: the values below are built-in sample data, not read from your file.")}{" "}
      No AI provider is enabled (see DESIGN.md D-014).
    </div>
  ) : null;
  // Row-change feedback: outline on rows an undecided proposal targets, fill on rows just changed.
  const feedback = {
    // The proposal just applied may still be on screen for a moment; it is no longer waiting.
    pending: feedbackCells([assistantProposal, pending, ...restored].filter((p) => p?.id !== applied?.proposalId), batch.review),
    applied: applied && applied.revision === batch.revision ? applied.cells : new Map(),
    appliedKey: applied?.revision ?? 0,
  };

  /**
   * The voice assistant, used by the Voice Assistant page and by the Assistant button on Retailers (D-097): one set of
   * tables and one panel, so both have the same pipeline, safeguards and animation.
   */
  const voiceTables = (fullPage: boolean) =>
    batch.review && (
      <VoiceStage
        scene={scene}
        embedded={!fullPage}
        review={batch.review}
        issues={issues}
        disabled={busy || (!fullPage && scene.stage !== "idle")}
        run={runOp}
        feedback={{ pending: feedbackCells([pending, ...restored].filter((p) => p?.id !== applied?.proposalId && p?.id !== assistantProposal?.id), batch.review, { itemCell: false }), applied: new Map(), appliedKey: 0, attention: attentionCells(attention, batch.review) }}
        activeGroupId={focus?.groupId ?? null}
        attentionGroupIds={new Set(attention.filter((a) => !a.rowId && a.field === "retailerName" && a.groupId).map((a) => a.groupId!))}
        workingText={WORKING_ON[convoLang]}
        readOnly={fullPage}
        itemMarker={fullPage}
      />
    );
  const voicePanel = (inline: boolean) =>
    batch.review && (
      <ConversationPanel
        onOpenHref={(href) => router.push(href)}
        inline={inline}
        // Retailers (D-104): the Assistant button is the first click of the conversation, and its word while ready.
        startOnOpen={inline}
        readyLabel={inline ? "Assistant" : undefined}
        review={batch.review}
        issues={issues}
        disabled={busy || voiceEnabled === null}
        voiceEnabled={voiceEnabled !== false}
        transcribe={transcribe}
        interpret={interpret}
        command={voiceCommand}
        decide={decideCommand}
        resolveClarification={resolveClarification}
        cancelClarification={cancelClarification}
        onScene={setScene}
        onFocus={setFocus}
        onAttention={setAttention}
        onNavigate={(to, retailer) => router.push(navigationHref(to, retailer))}
        onPendingChange={setCommandPending}
        onProposalChange={(p) => {
          setAssistantProposal(p);
          loadProposals();
        }}
        closedProposalIds={closedProposals.map((p) => p.id)}
        speak={speechOutput === "browser" ? undefined : speakReply}
        onLangChange={setConvoLang}
      />
    );

  /** Document name, status and processing steps (above the content, or below the table while reviewing). */
  const docHeader = (asHeading: boolean) => (
    <>
      <p className="small"><Link href={DOCUMENTS_HREF}>← All documents</Link></p>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 16 }}>
        {asHeading ? (
          <h1 className="page-title" style={{ margin: 0 }}>{batch.document.originalName}</h1>
        ) : (
          <p className="page-title" style={{ margin: 0 }}>{batch.document.originalName}</p>
        )}
        <span className={`badge ${batch.status}`} aria-live="polite">{STATUS_LABEL[batch.status]}</span>
        {batch.extraction?.demo && <span className="badge demo">DEMO DATA — document was not read</span>}
      </div>
      <StatusStepper status={batch.status} manual={manual} />
    </>
  );
  const docViewer = (
    <section className="panel doc-viewer" aria-label="Uploaded document">
      <h2>Salesperson document</h2>
      {isPdf ? (
        <iframe src={`${base}/document`} title="Uploaded PDF" />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={`${base}/document`} alt="Uploaded salesperson record" />
      )}
      <p className="small muted">
        {(batch.document.sizeBytes / 1024).toFixed(0)} KB · uploaded {new Date(batch.createdAt).toLocaleString("en-IN")}
      </p>
    </section>
  );

  return (
    <>
      {pending && (
        <ConfirmDialog
          question={pending.preview.question}
          details={pending.reasons}
          confirmLabel={pending.preview.confirmLabel}
          busy={busy}
          onConfirm={() => decide(true)}
          onCancel={() => decide(false)}
        />
      )}
      {paidAsk && (
        <ConfirmDialog
          question="Read this document with a paid service?"
          details={[paidAsk, "The document is sent to that external service and the reading is charged."]}
          confirmLabel="Read with paid service"
          cancelLabel="Don't read"
          busy={busy}
          onConfirm={() => void readDocument(true)}
          onCancel={() => setPaidAsk(null)}
        />
      )}
      {askCancelUpload && (
        <ConfirmDialog
          question="Cancel this upload? Nothing will be populated and this document can no longer be reviewed. You can upload it again later."
          confirmLabel="Cancel upload"
          cancelLabel="Keep upload"
          busy={busy}
          onConfirm={() => act(() => postJson<BatchView>(`${base}/cancel`, {})).finally(() => setAskCancelUpload(false))}
          onCancel={() => setAskCancelUpload(false)}
        />
      )}
      {!reviewing && !agentProcessing && docHeader(true)}
      {reviewing && <h1 className="visually-hidden">Review {batch.document.originalName}</h1>}

      {/* Opened from an upload of a file already stored (2026-11-16): say so once; nothing was read again. */}
      {arrivedExisting && (
        <p className="banner info" role="status">
          {arrivedExisting === "duplicate"
            ? "This file was uploaded before, so it was not read or added again. This is that document."
            : "Your earlier upload had already arrived, so nothing was uploaded twice. This is that document."}
        </p>
      )}
      {legacyNote}
      {!agentProcessing && !agentApplying && dateNote}
      {error && <ErrorNote error={error} />}
      {!agentProcessing && !agentApplying && agentHistory}
      {closedProposals.length > 0 && (
        <WaitingProposals proposals={[]} closed={closedProposals} busy={busy} onDecide={() => {}} onDismissClosed={() => setClosedProposals([])} />
      )}
      {!reviewing && demoNotice}

      {reviewing && batch.review && (flow.phase === "done" || placementAnswered) && <IntegrationResult review={batch.review} issues={issues} />}
      {reviewing && !agentApplying && !agentProcessing && question && <PlacementQuestionCard key={`${question.target}@${batch.revision}`} question={question} busy={busy} onAnswer={answerPlacement} />}

      {(flow.phase === "reading" || flow.phase === "processed" || flow.phase === "failed" || flow.phase === "reviewing") && (view?.progress?.length ?? 0) > 0 && <NarrationControl narration={narration} asking={flow.phase === "reading" ? asking : undefined} />}
      {flow.phase === "reading" ? (
        <>
          <AgentReading key={readingSince(batch)} fileName={batch.document.originalName} startedAt={readingSince(batch)} unreachable={unreachable} stage={batch.extraction?.progress?.stage} events={view?.progress} />
          <AgentActivity events={view?.progress ?? NO_EVENTS} jobId={jobId} />
          {connection?.lost && (
            <p className="agent-status" data-poll-state="lost">
              Still no answer from the server. Nothing has changed on your document.{" "}
              <button className="btn" onClick={() => poller.current?.checkNow()}>Check now</button>
            </p>
          )}
        </>
      ) : flow.phase === "processed" ? (
        <>
          <AgentReading fileName={batch.document.originalName} startedAt={batch.updatedAt} unreachable={false} stage="done" events={view?.progress} />
          {/* A reading done within seconds still shows what each agent did (2026-11-15). */}
          <AgentActivity events={view?.progress ?? NO_EVENTS} jobId={jobId} />
        </>
      ) : flow.phase === "reviewing" && batch.review ? (
        <AgentReviewing review={batch.review} issues={issues} step={flow.reviewStep} />
      ) : flow.phase === "failed" ? (
        <AgentStopped
          fileName={batch.document.originalName}
          stage={batch.extraction?.progress?.stage}
          events={view?.progress}
          reason={batch.status === "extracting" ? "The reading did not finish (the server may have restarted). You can retry it or enter the order manually." : (batch.extraction?.error ?? "The reason was not recorded.")}
          busy={busy}
          onRetry={() => void readDocument()}
          onManual={() => act(() => postJson<BatchView>(`${base}/manual`, {}))}
          onCancel={(e) => { trigger.current = e.currentTarget; setAskCancelUpload(true); }}
        />
      ) : reviewing && batch.review && agentApplying ? (
        <>
          <UnderstoodCard review={batch.review} />
          <AgentApplying flow={flow} review={batch.review} issues={issues} needsAnswer={question !== null} />
        </>
      ) : reviewing && batch.review && proposed && mode === "conversation" ? (
        <>
          <div className="convo-top">
            <AgentTitle retailers={placedRetailers(batch.review).map((r) => r.name).join(", ") || batch.document.originalName} />
            <p className="small">
              <Link href={DOCUMENTS_HREF}>← All documents</Link> · <Link href={documentHref(id)}>Open in Retailers</Link> · {batch.document.originalName} <span className={`badge ${batch.status}`}>{STATUS_LABEL[batch.status]}</span>
              {batch.extraction?.demo && <span className="badge demo">DEMO DATA</span>}
            </p>
          </div>
          <WaitingProposals proposals={restored} closed={[]} busy={busy} onDecide={decideWaiting} onDismissClosed={() => {}} numberPad />
          <section className="convo-tables" aria-labelledby="review-h" onFocusCapture={trackFocus} onClickCapture={trackFocus}>
            <h2 id="review-h" tabIndex={-1} className="visually-hidden">Retailer tables</h2>
            {voiceTables(true)}
            <p className="small muted">
              Changes here are made by voice and saved only after you confirm. To correct a value by hand, <Link href={documentHref(id)}>open it in Retailers</Link>.{" "}
              <span className="tag manual">EDITED</span> = changed by you, <span className="tag unclear">UNCLEAR</span> = could not be read with confidence.
            </p>
            {demoNotice}
          </section>
          {voicePanel(false)}
          {/* Approval stays a separate, explicit button; the assistant never approves (D-075). */}
          <AgentPanel
            proposed={proposed}
            busy={busy}
            blockedReason={undecided ? "Decide on the proposed changes first." : undefined}
            correcting={correcting}
            onApprove={() => act(() => postJson<BatchView>(`${base}/confirm`, { revision: proposed.revision }))}
            onRequestCorrection={() => {
              setCorrecting(true);
              document.getElementById("issues-h")?.scrollIntoView({ behavior: "smooth" });
            }}
            onCancel={() => {
              trigger.current = document.activeElement as HTMLElement | null;
              setAskCancelUpload(true);
            }}
          />
          <IssuesPanel issues={issues} />
          {batch.review.documentNotes.length > 0 && (
            <div className="banner info">
              <strong>Notes from the document:</strong>
              <ul className="small">{batch.review.documentNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            </div>
          )}
          <details className="panel">
            <summary>Salesperson document</summary>
            {docViewer}
          </details>
        </>
      ) : reviewing && batch.review && proposed ? (
        <>
          {/* [Figma 442:2] The review screen starts with the retailer title and its item table (D-041). */}
          <section aria-labelledby="review-h" onFocusCapture={trackFocus} onClickCapture={trackFocus}>
            <h2 id="review-h" tabIndex={-1} className="visually-hidden">Review extracted information</h2>
            <InvoiceSummary notes={batch.review.documentNotes} date={batch.review.understanding?.documentDate ?? null} />
            {assistantOpen ? voiceTables(false) : <ReviewEditor review={batch.review} issues={issues} disabled={busy} run={runOp} feedback={feedback} itemMarker={false} />}
            <p className="small muted">
              Click a value to correct it. Values without a tag were read from the document; <span className="tag manual">EDITED</span> = set
              by you, <span className="tag unclear">UNCLEAR</span> = could not be read with confidence.
            </p>
          </section>
          {/* Below the tables while reviewing, so the screen starts with the retailer title as in Figma 442:2 (D-060). */}
          {demoNotice}
          <AgentPanel
            assistant={{ open: assistantOpen, canClose: scene.stage === "idle", onToggle: toggleAssistant, panel: voicePanel(true) }}
            proposed={proposed}
            busy={busy}
            blockedReason={undecided ? "Decide on the proposed changes below before approving." : undefined}
            correcting={correcting}
            onApprove={() => act(() => postJson<BatchView>(`${base}/confirm`, { revision: proposed.revision }))}
            onRequestCorrection={() => {
              setCorrecting(true);
              document.getElementById("issues-h")?.scrollIntoView({ behavior: "smooth" });
            }}
            onCancel={() => {
              trigger.current = document.activeElement as HTMLElement | null;
              setAskCancelUpload(true);
            }}
          />
          <WaitingProposals proposals={restored} closed={[]} busy={busy} onDecide={decideWaiting} onDismissClosed={() => {}} />
          <IssuesPanel issues={issues} />
          {batch.review.documentNotes.length > 0 && (
            <div className="banner info">
              <strong>Notes from the document:</strong>
              <ul className="small">{batch.review.documentNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            </div>
          )}
          <section aria-label="Document" style={{ marginTop: 32 }}>
            {docHeader(false)}
            {docViewer}
          </section>
        </>
      ) : (
        <div className="workspace">
          {docViewer}
          <div>
          {POLL_STATUSES.has(batch.status) && !view.canRetryExtraction && (
            <div className="banner info" role="status">Reading the document… this usually takes under a minute. If the reading service is busy, this page says so and you can retry or enter the order manually.</div>
          )}

          {batch.status === "uploaded" && (
            <div className="panel">
              <div className="banner info" role="status">
                Uploaded and stored. This document has not been read yet — nothing was sent to a reading service.
              </div>
              <div className="agent actions" style={{ display: "flex", gap: 8 }}>
                <button className="btn primary" disabled={busy} onClick={() => void readDocument()}>
                  {busy ? "Starting…" : "Read document"}
                </button>
                <button className="btn danger" disabled={busy} onClick={(e) => { trigger.current = e.currentTarget; setAskCancelUpload(true); }}>
                  Cancel upload
                </button>
              </div>
            </div>
          )}

          {view.canRetryExtraction && (
            <div className="panel">
              <div className="banner error" role="alert">
                {batch.status === "extracting"
                  ? "Extraction did not finish (the server may have restarted). You can retry it or enter the order manually."
                  : `Extraction failed: ${batch.extraction?.error ?? "unknown error"}`}
              </div>
              <div className="agent actions" style={{ display: "flex", gap: 8 }}>
                <button className="btn primary" disabled={busy} onClick={() => void readDocument()}>
                  Retry extraction
                </button>
                <button className="btn" disabled={busy} onClick={() => act(() => postJson<BatchView>(`${base}/manual`, {}))}>
                  Enter manually instead
                </button>
                <button className="btn danger" disabled={busy} onClick={(e) => { trigger.current = e.currentTarget; setAskCancelUpload(true); }}>
                  Cancel upload
                </button>
              </div>
            </div>
          )}

          {batch.status === "cancelled" && <div className="banner warning">This upload was cancelled. Nothing was populated.</div>}

          {batch.status === "populated" && (
            <>
              <div className="banner ok" role="status">
                Approved {batch.population && new Date(batch.population.populatedAt).toLocaleString("en-IN")}: populated{" "}
                {orders.length} order-entry form{orders.length === 1 ? "" : "s"}, one per retailer.
                {metrics && (
                  <span className="small">
                    {" "}
                    {metrics.corrections} correction{metrics.corrections === 1 ? "" : "s"} during review
                    {metrics.reviewSeconds !== null && ` · review took ${Math.max(1, Math.round(metrics.reviewSeconds / 60))} min`}
                  </span>
                )}
              </div>
              <OrderForms orders={orders} linkToOrder />
            </>
          )}

          </div>
        </div>
      )}

      {audit && audit.length > 0 ? (
        <ActivityPanel
          events={audit}
          disabled={busy}
          onRevert={batch.status === "in_review" ? proposeRevert : undefined}
        />
      ) : batch.edits.length > 0 && (
        // Records from before the audit trail existed (v1.0) only have the batch's own change log.
        <details className="panel">
          <summary>Change history ({batch.edits.length})</summary>
          <ol className="small">
            {batch.edits.map((e, i) => (
              <li key={i}>
                {new Date(e.at).toLocaleTimeString("en-IN")} — {e.summary}
              </li>
            ))}
          </ol>
        </details>
      )}
    </>
  );
}

/** Table cells the assistant points out (D-075): a line's field, or a retailer's delivery details on its first line. */
function attentionCells(targets: FocusTarget[], review: NonNullable<BatchView["batch"]["review"]>): FeedbackCells {
  const cells: FeedbackCells = new Map();
  const mark = (rowId: string, cell: FeedbackCell) => cells.set(rowId, new Set([...(cells.get(rowId) ?? []), cell]));
  for (const t of targets) {
    if (t.rowId) mark(t.rowId, (t.field as FeedbackCell | undefined) ?? "productName");
    else if (t.groupId && t.field === "deliveryOrInstructions") {
      const first = review.rows.find((r) => r.groupId === t.groupId);
      if (first) mark(first.id, "delivery");
    }
  }
  return cells;
}
