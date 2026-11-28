"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { TERMINAL_STATES, WORKING_STATES, type AgentDocumentStatus, type AgentReportRow } from "@/domain/agent";
import type { Transcription } from "@/domain/actions";
import type { AgentTaskView } from "@/server/agent/orchestrator";
import type { WorkspaceOutcome } from "@/server/service";
import type { NavigationTarget } from "@/server/voice/ports";
import { workspaceMessage } from "./workspace-command";
import { ApiError, api, postJson } from "./api";
import { ConfirmDialog } from "./confirm-dialog";
import { withDemoPass } from "./demo-pass";
import { micLog, startFailureMessage, startMicRecording, type Recorder, type StartRecording } from "./voice-assistant";
import { documentHref } from "./opening";
import { NarrationControl, serviceSpeaker, useNarration, type Speaker } from "./narrator";
import { defaultVoiceUploadDeps, handOffVoiceUpload, useVoiceUpload, type VoiceUploadDeps } from "./voice-upload";
import { playVoiceHandOff } from "./agent-cursor-layer";

/**
 * Minimal panel for the deterministic agent (D-034, Phase 1): start a task by typing or
 * speaking, see what it is doing and on which documents, answer its questions, confirm
 * each change, approve drafts, cancel or retry. Every state shown comes from the server;
 * nothing is reported as done until the server says so. Design refinement comes later.
 */

const DOC_STATUS: Record<AgentDocumentStatus, string> = {
  pending: "To do",
  reading: "Reading…",
  skipped: "Skipped",
  needs_manual_entry: "Needs manual entry",
  extraction_failed: "Could not be read",
  needs_review: "Needs review",
  ready: "Ready for approval",
  approved: "Draft orders created",
  approval_failed: "Approval failed",
};

const RESULT_LABEL: Record<AgentReportRow["result"], string> = {
  approved: "Approved — draft orders created",
  needs_attention: "Needs attention",
  failed: "Failed",
  not_selected: "Not selected",
  skipped: "Skipped",
};
/** Task states in which one document can be recovered or corrected without restarting the task. */
const RECOVERY_STATES = new Set(["awaiting_clarification", "awaiting_approval", "partially_completed", "failed"]);

const newRequestId = () => crypto.randomUUID();
export const DEFAULT_REQUEST = "Process today's distributor slips and prepare draft orders for each retailer.";

export function AgentPanel({
  onChanged,
  onNavigate,
  onOpen = (href) => window.location.assign(href),
  startRecording = startMicRecording,
  voiceUpload: voiceUploadDeps,
}: {
  onChanged?: () => void;
  /** A spoken/typed "show documents that need review" etc. (D-046): the page navigates or filters. */
  onNavigate?: (to: NavigationTarget, retailer?: string) => void;
  /** D-152: opens a page by its address (the uploaded document's Retailer page). */
  onOpen?: (href: string) => void;
  startRecording?: StartRecording;
  /** D-152: replaces the voice upload's requests (tests). */
  voiceUpload?: VoiceUploadDeps;
}) {
  const [task, setTask] = useState<AgentTaskView | null>(null);
  const [answer, setAnswer] = useState("");
  const [value, setValue] = useState("");
  const [allowPaid, setAllowPaid] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Documents chosen in the plan (Phase 2 selection). */
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [askApprove, setAskApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the server understood when the request was not the agent task (navigation, "which document?", …). */
  const [notice, setNotice] = useState<string | null>(null);
  const recorder = useRef<Recorder | null>(null);
  /** D-152: one conversation id for this panel, sent with each command; a spoken command's replies are spoken too. */
  const [conversationId] = useState(() => newRequestId().replace(/-/g, ""));
  const spokenTurn = useRef(false);
  const [uploadSpeaker] = useState<Speaker | null>(() => (typeof window === "undefined" ? null : serviceSpeaker()));
  const upload = useVoiceUpload(
    voiceUploadDeps ??
      defaultVoiceUploadDeps(onOpen, (text, lang) => {
        if (spokenTurn.current && uploadSpeaker?.available) void uploadSpeaker.speak(text, lang).catch(() => undefined);
      }),
  );
  useEffect(() => {
    if (upload.state.phase === "ended") setNotice(upload.state.message);
  }, [upload.state]);

  const show = useCallback((t: AgentTaskView) => {
    setTask(t);
    setAnswer("");
    if (t.pending?.kind === "change") setValue(t.pending.valueCheck && !t.pending.valueCheck.mustRetype ? t.pending.valueCheck.value : "");
    if (t.pending?.kind === "approval") setSelected(new Set(t.pending.documents.map((d) => d.batchId)));
    if (t.pending?.kind === "plan") setChosen(new Set(t.pending.documents.filter((d) => d.action !== "skip").map((d) => d.batchId)));
  }, []);

  // Resume the latest task (e.g. after a reload or a server restart).
  useEffect(() => {
    api<{ tasks: AgentTaskView[] }>("/api/agent/tasks")
      .then(({ tasks }) => {
        const open = tasks.find((t) => !TERMINAL_STATES.has(t.state));
        if (open) show(open);
      })
      .catch(() => undefined);
    return () => recorder.current?.cancel();
  }, [show]);

  // While the server works in the background (documents being read) or finishes a requested
  // cancellation, check every 2 s so each document's status and the final, server-confirmed
  // outcome appear without a manual refresh.
  const working = Boolean(task) && WORKING_STATES.has(task!.state) && !task!.interrupted;
  useEffect(() => {
    if (!working || !task) return;
    const timer = setInterval(() => {
      api<AgentTaskView>(`/api/agent/tasks/${task.id}`).then(show).catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [working, task, show]);

  /** Sends one request; the panel shows only what the server returns. */
  async function send(path: string, body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      show(await postJson<AgentTaskView>(path, { ...body, requestId: newRequestId() }));
      onChanged?.();
    } catch (e) {
      const err = e as ApiError;
      setError(err.message);
      if (task && (err.code === "STALE_REVISION" || err.code === "CONFLICT" || err.code === "INVALID_TRANSITION")) {
        await api<AgentTaskView>(`/api/agent/tasks/${task.id}`).then(show).catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  const base = task ? `/api/agent/tasks/${task.id}` : "";
  /**
   * The same box understands navigation and the agent task (D-046): the words go to the shared
   * command endpoint first; only the agent task starts a task (with the same words or recording).
   */
  async function start(body: { text?: string; transcriptionId?: string }) {
    setBusy(true);
    setError(null);
    setNotice(null);
    spokenTurn.current = Boolean(body.transcriptionId);
    let outcome: WorkspaceOutcome;
    try {
      // D-153: the person's own timezone, so "aaj" and "kal" are their day, not the server's.
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      outcome = await postJson<WorkspaceOutcome>("/api/commands", { ...body, requestId: newRequestId(), context: { conversationId, ...(timeZone ? { timeZone } : {}) } });
    } catch (e) {
      setError(`${(e as ApiError).message} Nothing was started.`);
      setBusy(false);
      return;
    }
    setBusy(false);
    if (outcome.status === "agent_task") return send("/api/agent/tasks", body);
    // D-152: the server issued an upload action: ask for the file (the person's click opens the picker).
    if (outcome.status === "upload_requested") {
      setNotice(outcome.reply.text);
      // D-158: the request moves to the Upload section (the sidebar follows), which says and runs the search there.
      const href = handOffVoiceUpload(outcome);
      if (href) return void playVoiceHandOff().then(() => onOpen(href)); // D-159: the Figma hand-off first
      return upload.begin(outcome); // this tab cannot keep it: the search runs here instead
    }
    if (outcome.status === "upload_clarification") {
      if (spokenTurn.current && uploadSpeaker?.available) void uploadSpeaker.speak(outcome.reply.text, outcome.reply.lang).catch(() => undefined);
      return setNotice(outcome.reply.text);
    }
    if (outcome.status === "navigate") {
      if (outcome.retailer) onNavigate?.(outcome.to, outcome.retailer);
      else onNavigate?.(outcome.to);
    }
    setNotice(workspaceMessage(outcome));
  }

  async function speak() {
    setError(null);
    if (!listening) {
      try {
        // The auto-stop calls stopAndSend, which reads the recorder from the ref (no stale "not listening" state).
        recorder.current = await startRecording(() => void stopAndSend());
        setListening(true);
      } catch (e) {
        setError(startFailureMessage(e));
      }
      return;
    }
    await stopAndSend();
  }

  async function stopAndSend() {
    const rec = recorder.current;
    recorder.current = null;
    setListening(false);
    if (!rec) return;
    setBusy(true);
    let audio: Uint8Array;
    try {
      audio = await rec.stop(); // the browser recorder refuses empty, too-short and silent recordings
    } catch (e) {
      setError(`${(e as Error).message} Nothing was sent.`);
      setBusy(false);
      return;
    }
    try {
      const form = new FormData();
      form.append("audio", new Blob([audio as BlobPart], { type: "audio/wav" }), "request.wav");
      form.append("requestId", newRequestId());
      micLog("upload started", { endpoint: "/api/voice/transcriptions", mimeType: "audio/wav", bytes: audio.length });
      const { transcription } = await withDemoPass(() => api<{ transcription: Transcription }>("/api/voice/transcriptions", { method: "POST", body: form }));
      micLog("upload succeeded", { transcriptionId: transcription.id });
      setBusy(false);
      await start({ transcriptionId: transcription.id });
    } catch (e) {
      const err = e as ApiError;
      micLog(err.code === "NETWORK" ? "upload failed: not delivered" : "upload delivered, server answered with an error", { code: err.code ?? err.name });
      setError(err.code === "NETWORK" ? `The recording could not be sent: ${err.message} Nothing was started.` : `${err.message} Nothing was started.`);
      setBusy(false);
    }
  }

  const terminal = task ? TERMINAL_STATES.has(task.state) : true;
  const p = task?.pending ?? null;

  return (
    <section className="panel agent-task" aria-labelledby="agent-task-h">
      <h2 id="agent-task-h">Assistant: process documents</h2>
      {upload.element}
      {error && (
        <div className="banner error" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <div className="banner info" role="status">
          {notice}
        </div>
      )}
      {terminal && (
        <div className="actions">
          {/* One fixed task: nothing here is typed (D-083). A spoken request goes through the same start. */}
          <button className="btn primary" type="button" disabled={busy || listening} onClick={() => void start({ text: DEFAULT_REQUEST })}>
            Process today&apos;s documents
          </button>
          <button className="btn" type="button" onClick={() => void speak()} disabled={busy}>
            {listening ? "Stop and send" : "Speak"}
          </button>
        </div>
      )}

      {task && (
        <>
          <p className="voice-status" role="status" aria-live="polite">
            <span className={`dot ${terminal ? (task.state === "completed" ? "done" : task.state === "failed" ? "failed" : "idle") : p ? "confirmation" : "applying"}`} aria-hidden="true" /> {task.label}
          </p>
          <p className="small">
            <span className="muted">{task.input.via === "voice" ? "Heard" : "Request"}:</span> “{task.input.text}”
          </p>
          <TaskNarration task={task} />

          {task.documents.length > 0 && (
            <table className="grid">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Status</th>
                  <th>Retailers (one draft order each)</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {task.documents.map((d) => (
                  <tr key={d.batchId}>
                    <td>
                      <a href={documentHref(d.batchId)}>{d.name}</a>
                    </td>
                    <td>{DOC_STATUS[d.status]}</td>
                    <td className="small">
                      {d.retailers.length ? (
                        <details>
                          <summary>{d.retailers.map((r) => `${r.name} (${r.lines.length} line${r.lines.length === 1 ? "" : "s"})`).join(" · ")}</summary>
                          {d.retailers.map((r) => (
                            <div key={r.groupId ?? r.name}>
                              <strong>{r.name}</strong>
                              {r.delivery ? ` — ${r.delivery}` : ""}
                              <ul>
                                {r.lines.map((l, i) => (
                                  <li key={l.rowId ?? i}>
                                    {l.product}: {l.quantity} {l.unit}
                                    {l.rate ? ` @ ${l.rate}` : ""}
                                    {l.scheme ? ` (${l.scheme})` : ""}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ))}
                        </details>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="small">
                      {d.message ?? d.blocking.join(" ")}
                      {RECOVERY_STATES.has(task.state) && (d.status === "extraction_failed" || d.status === "needs_manual_entry" || (d.status === "needs_review" && d.batchStatus === "extracting")) && (
                        <span className="actions">
                          <button className="btn" disabled={busy} onClick={() => void send(`${base}/documents/${d.batchId}`, { revision: task.revision, action: "read" })}>
                            Retry reading
                          </button>
                          {(d.status === "extraction_failed" || d.status === "needs_manual_entry") && (
                            <button className="btn" disabled={busy} onClick={() => void send(`${base}/documents/${d.batchId}`, { revision: task.revision, action: "manual" })}>
                              Enter manually
                            </button>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {p?.kind === "plan" && (
            <div className="msg">
              <strong>Plan — nothing has been done yet. Choose the documents to process:</strong>
              <ul className="small">
                {p.documents.map((d) => (
                  <li key={d.batchId}>
                    <label>
                      <input
                        type="checkbox"
                        disabled={d.action === "skip"}
                        checked={chosen.has(d.batchId)}
                        onChange={(e) => {
                          const next = new Set(chosen);
                          if (e.target.checked) next.add(d.batchId);
                          else next.delete(d.batchId);
                          setChosen(next);
                        }}
                      />{" "}
                      {d.name} — {d.note}
                    </label>
                  </li>
                ))}
              </ul>
              <ol className="small">
                {p.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              {p.paidExtraction && (
                <label className="small">
                  <input type="checkbox" checked={allowPaid} onChange={(e) => setAllowPaid(e.target.checked)} /> Allow reading with the paid external service (costs money)
                </label>
              )}
              <div className="actions">
                <button
                  className="btn primary"
                  disabled={busy || chosen.size === 0}
                  onClick={() => void send(`${base}/plan`, { revision: task.revision, allowPaidExtraction: p.paidExtraction && allowPaid, batchIds: [...chosen] })}
                >
                  {`Process ${chosen.size} document(s)`}
                </button>
              </div>
            </div>
          )}

          {p?.kind === "question" && (
            <form
              className="msg"
              onSubmit={(e) => {
                e.preventDefault();
                void send(`${base}/answer`, { revision: task.revision, questionId: p.question.id, answer });
              }}
            >
              <label htmlFor="agent-answer">{p.question.text}</label>
              {p.question.error && (
                <p className="small error-text" role="alert">
                  {p.question.error}
                </p>
              )}
              <div className="voice-text">
                <input id="agent-answer" value={answer} onChange={(e) => setAnswer(e.target.value)} disabled={busy} autoComplete="off" />
                <button className="btn primary" type="submit" disabled={busy || !answer.trim()}>
                  Answer
                </button>
                {(p.question.kind === "unit" || p.question.kind === "duplicate") && (
                  <button className="btn" type="button" disabled={busy} onClick={() => void send(`${base}/answer`, { revision: task.revision, questionId: p.question.id, answer: "keep" })}>
                    Keep
                  </button>
                )}
                {p.question.kind === "duplicate" && (
                  <button className="btn" type="button" disabled={busy} onClick={() => void send(`${base}/answer`, { revision: task.revision, questionId: p.question.id, answer: "remove" })}>
                    Remove
                  </button>
                )}
                {(p.question.kind === "assign" || p.question.kind === "placement") &&
                  (p.question.choices ?? []).map((c) => (
                    <button key={c} className="btn" type="button" disabled={busy} onClick={() => void send(`${base}/answer`, { revision: task.revision, questionId: p.question.id, answer: c })}>
                      {c}
                    </button>
                  ))}
                {(p.question.kind === "field" || p.question.kind === "assign" || p.question.kind === "placement") && (
                  <button className="btn" type="button" disabled={busy} onClick={() => void send(`${base}/answer`, { revision: task.revision, questionId: p.question.id, answer: "skip" })}>
                    Skip
                  </button>
                )}
              </div>
            </form>
          )}

          {p?.kind === "change" && (
            <div className="msg">
              <strong>{p.question}</strong>
              <ul className="small">
                {p.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              {p.valueCheck && (
                <div className="value-check">
                  <label htmlFor="agent-value">{p.valueCheck.alternatives?.length ? `${[p.valueCheck.value, ...p.valueCheck.alternatives].join(" or ")}? Type the exact ${p.valueCheck.field}:` : p.valueCheck.mustRetype ? `Type the ${p.valueCheck.field} to confirm it:` : `Confirm the new ${p.valueCheck.field}:`}</label>
                  <input id="agent-value" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} autoComplete="off" />
                  <span className="small muted"> was {p.valueCheck.before ?? "not set or unreadable"}</span>
                </div>
              )}
              {p.error && (
                <p className="small error-text" role="alert">
                  {p.error}
                </p>
              )}
              <div className="actions">
                <button
                  className="btn primary"
                  disabled={busy || (Boolean(p.valueCheck) && !value.trim())}
                  onClick={() => void send(`${base}/change`, { revision: task.revision, decision: "confirm", ...(p.valueCheck ? { confirmedValue: value.trim() } : {}) })}
                >
                  Apply change
                </button>
                <button className="btn" disabled={busy} onClick={() => void send(`${base}/change`, { revision: task.revision, decision: "decline" })}>
                  Don&apos;t change (leave for manual review)
                </button>
              </div>
            </div>
          )}

          {p?.kind === "approval" && (
            <div className="msg">
              <strong>Ready for your approval. Each retailer gets its own draft order; nothing is invoiced, posted or charged.</strong>
              <ul className="small">
                {p.documents.map((d) => (
                  <li key={d.batchId}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selected.has(d.batchId)}
                        onChange={(e) => {
                          const next = new Set(selected);
                          if (e.target.checked) next.add(d.batchId);
                          else next.delete(d.batchId);
                          setSelected(next);
                        }}
                      />{" "}
                      {d.name}: {d.retailers.join(", ")}
                    </label>
                  </li>
                ))}
              </ul>
              <div className="actions">
                <button className="btn primary" disabled={busy} onClick={() => setAskApprove(true)}>
                  {selected.size ? `Create draft orders for ${selected.size} document(s)` : "Finish without approving"}
                </button>
              </div>
            </div>
          )}
          {askApprove && p?.kind === "approval" && (
            <ConfirmDialog
              question={
                selected.size
                  ? `Create draft orders for ${p.documents
                      .filter((d) => selected.has(d.batchId))
                      .map((d) => `${d.name} (${d.retailers.length} retailer${d.retailers.length === 1 ? "" : "s"})`)
                      .join(", ")}?`
                  : "Finish without creating any draft orders?"
              }
              details={["One draft order per retailer — retailers are never combined.", "Draft orders only: nothing is invoiced, posted to Diamond, paid or charged."]}
              confirmLabel={selected.size ? "Create draft orders" : "Finish"}
              busy={busy}
              onCancel={() => setAskApprove(false)}
              onConfirm={() => {
                setAskApprove(false);
                void send(`${base}/approve`, { revision: task.revision, documents: p.documents.filter((d) => selected.has(d.batchId)).map((d) => ({ batchId: d.batchId, revision: d.revision })) });
              }}
            />
          )}

          {task.notice && (
            <p className="msg" role="status">
              {task.notice}
            </p>
          )}

          {task.outcome?.documents && task.outcome.documents.length > 0 && (
            <table className="grid" aria-label="Result per document">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Result</th>
                  <th>Read by this task</th>
                  <th className="num">Corrections</th>
                  <th className="num">Draft orders</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {task.outcome.documents.map((r) => (
                  <tr key={r.batchId}>
                    <td>
                      <a href={r.link}>{r.name}</a>
                    </td>
                    <td>{RESULT_LABEL[r.result]}</td>
                    <td>{r.read ? "Yes" : "No"}</td>
                    <td className="num">{r.corrections}</td>
                    <td className="num">{r.orderIds.length}</td>
                    <td className="small">{r.reason ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {task.outcome && (
            <div className={`banner ${task.state === "completed" ? "ok" : task.state === "cancelled" ? "info" : "warning"}`}>
              <strong>{task.outcome.summary}</strong>
              {[...task.outcome.approved, ...task.outcome.manualReview.map((m) => `Needs attention — ${m}`), ...task.outcome.failed.map((m) => `Failed — ${m}`)].length > 0 && (
                <ul className="small">
                  {task.outcome.approved.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                  {task.outcome.manualReview.map((m) => (
                    <li key={m}>Needs attention — {m}</li>
                  ))}
                  {task.outcome.failed.map((m) => (
                    <li key={m}>Failed — {m}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="actions">
            {!terminal && !task.interrupted && (
              <button className="btn danger" disabled={busy} onClick={() => void send(`${base}/cancel`, {})}>
                Cancel task
              </button>
            )}
            {(task.state === "failed" || task.state === "partially_completed" || task.interrupted) && !task.outcome?.summary.startsWith("Not started") && (
              <button className="btn" disabled={busy} onClick={() => void send(`${base}/retry`, { revision: task.revision })}>
                Retry
              </button>
            )}
            <button className="btn link" disabled={busy} onClick={() => void api<AgentTaskView>(base).then(show).catch((e) => setError((e as Error).message))}>
              Refresh
            </button>
          </div>

          <details className="small">
            <summary>Activity ({task.log.length})</summary>
            <ol>
              {task.log.map((l, i) => (
                <li key={i} className={l.ok ? undefined : "error-text"}>
                  {new Date(l.at).toLocaleTimeString("en-IN")} — {l.kind === "tool" ? `Tool ${l.label}` : l.label}
                  {l.detail ? `: ${l.detail}` : ""}
                </li>
              ))}
            </ol>
          </details>
        </>
      )}
    </section>
  );
}

const NO_EVENTS: never[] = [];

/**
 * D-143: spoken progress of the task's documents, from the backend's own progress events (D-124) only — the same
 * opt-in narration as the document page (D-125/D-126: the assistant's voice, captions, each event said once, a few
 * combined lines at a time). One document at a time, the first one still being processed, so two voices never speak
 * together. It never calls the server itself and never says a stage the backend has not recorded.
 */
function TaskNarration({ task }: { task: AgentTaskView }) {
  const [speaker] = useState<Speaker>(() => serviceSpeaker());
  const docs = task.progress ?? [];
  const current = docs.find((d) => !d.events.some((e) => e.kind === "saved" || e.kind === "failed")) ?? docs[docs.length - 1];
  if (!current || current.events.length === 0) return null;
  return <DocumentNarration key={current.batchId} documentId={current.batchId} events={current.events} speaker={speaker} />;
}

function DocumentNarration({ documentId, events, speaker }: { documentId: string; events: NonNullable<AgentTaskView["progress"]>[number]["events"]; speaker: Speaker }) {
  const narration = useNarration({ documentId, events: events ?? NO_EVENTS, speaker });
  return <NarrationControl narration={narration} />;
}
