"use client";

import { useEffect, useRef, useState } from "react";
import type { Transcription } from "@/domain/actions";
import type { WorkspaceOutcome } from "@/server/service";
import type { NavigationTarget } from "@/server/voice/ports";
import { ApiError, api, newRequestId, postJson } from "./api";
import { ErrorNote, transcriptLabel } from "./assistant";
import { DOCUMENTS_HREF, RETAILERS_HREF, UPLOAD_HREF } from "./opening";
import { MAX_RECORDING_MS, micLog, startFailureMessage, startMicRecording, type Recorder, type StartRecording } from "./voice-assistant";
import { nothingChanged } from "./workflow";

/** Where each navigation intent goes (D-046). */
export function navigationHref(to: NavigationTarget, retailer?: string): string {
  switch (to) {
    case "needs_review":
      return `${DOCUMENTS_HREF}?filter=attention`;
    case "documents":
      return DOCUMENTS_HREF;
    case "orders":
      return retailer ? `/orders?retailer=${encodeURIComponent(retailer)}` : "/orders";
    case "retailers":
      return RETAILERS_HREF; // the latest document's retailer-wise tables
    case "upload":
      return UPLOAD_HREF;
  }
}

const NAV_TEXT: Record<NavigationTarget, string> = {
  needs_review: "Showing the documents that need review.",
  documents: "Showing all documents.",
  upload: "Opening the upload screen.",
  orders: "Showing the draft orders.",
  retailers: "Showing the retailers.",
};

/** One line describing what the server answered (nothing in a workspace answer changed data). */
export function workspaceMessage(o: WorkspaceOutcome): string {
  switch (o.status) {
    case "navigate":
      return o.to === "orders" && o.retailer ? `Showing the draft orders for “${o.retailer}”.` : NAV_TEXT[o.to];
    case "needs_document":
    case "info":
      return o.message;
    case "unsupported":
      return nothingChanged(o.reason);
    case "agent_task":
      return "That is the task for today's documents. Start it from the assistant on the Documents page.";
    case "read_offered":
      return `“${o.documentName}” has not been read yet.`;
    case "answer":
      return o.message;
    case "approval_requested":
      return o.message;
    case "upload_requested":
    case "upload_clarification":
      return o.reply.text;
    default:
      return "Open the document's review to continue.";
  }
}

const mediaAvailable = () => typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

/**
 * The assistant box for Upload and a document that is not read yet (D-046): typed or spoken.
 * It only asks the server what was meant; navigation is done by the page, and "read this
 * document" is offered with a button — reading starts only when the employee presses it.
 */
export function WorkspaceCommand({
  batchId,
  onNavigate,
  onRead,
  startRecording = startMicRecording,
}: {
  /** The document on screen, if any (its names help the recognition; "read this document" refers to it). */
  batchId?: string;
  onNavigate: (to: NavigationTarget, retailer?: string) => void;
  /** Starts reading the current document through the page's own Read action (incl. paid confirmation). */
  onRead?: () => Promise<unknown> | void;
  startRecording?: StartRecording;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<"idle" | "listening" | "transcribing" | "understanding">("idle");
  const [outcome, setOutcome] = useState<WorkspaceOutcome | null>(null);
  /** Whether the answer came from a recording or the text box (D-071). */
  const [spoken, setSpoken] = useState(false);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [micOk, setMicOk] = useState(true);
  const recorder = useRef<Recorder | null>(null);

  useEffect(() => {
    setMicOk(mediaAvailable());
    return () => recorder.current?.cancel();
  }, []);

  async function ask(body: { text?: string; transcriptionId?: string }) {
    setSpoken(Boolean(body.transcriptionId));
    setPhase("understanding");
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      const o = await postJson<WorkspaceOutcome>("/api/commands", { ...body, requestId: newRequestId(), ...(batchId ? { context: { batchId } } : {}) });
      setOutcome(o);
      if (o.status === "navigate") {
        if (o.retailer) onNavigate(o.to, o.retailer);
        else onNavigate(o.to);
      }
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    } finally {
      setBusy(false);
      setPhase("idle");
    }
  }

  async function startListening() {
    setError(null);
    try {
      // The auto-stop calls stopAndSend, which reads the recorder from the ref (no stale "idle" phase).
      recorder.current = await startRecording(() => void stopAndSend());
      setOutcome(null);
      setPhase("listening");
    } catch (e) {
      setError({ message: startFailureMessage(e) }); // keeps the recorder's specific reason (e.g. access blocked)
    }
  }

  async function stopAndSend() {
    const rec = recorder.current;
    recorder.current = null;
    if (!rec) return;
    setError(null);
    setPhase("transcribing");
    setBusy(true);
    let audio: Uint8Array;
    try {
      audio = await rec.stop(); // the browser recorder refuses empty, too-short and silent recordings
    } catch (e) {
      setError({ message: `${(e as Error).message} Nothing was sent.` });
      setBusy(false);
      setPhase("idle");
      return;
    }
    try {
      const form = new FormData();
      form.append("audio", new Blob([audio as BlobPart], { type: "audio/wav" }), "command.wav");
      form.append("requestId", newRequestId());
      if (batchId) form.append("batchId", batchId);
      micLog("upload started", { endpoint: "/api/voice/transcriptions", mimeType: "audio/wav", bytes: audio.length });
      const { transcription } = await api<{ transcription: Transcription }>("/api/voice/transcriptions", { method: "POST", body: form });
      micLog("upload succeeded", { transcriptionId: transcription.id });
      await ask({ transcriptionId: transcription.id });
    } catch (e) {
      const err = e as ApiError;
      micLog(err.code === "NETWORK" ? "upload failed: not delivered" : "upload delivered, server answered with an error", { code: err.code ?? err.name });
      setError({ message: nothingChanged(err.code === "NETWORK" ? `The recording could not be sent: ${err.message}` : err.message), code: err.code });
      setBusy(false);
      setPhase("idle");
    }
  }

  function discard() {
    recorder.current?.cancel(); // logged by the recorder
    recorder.current = null;
    setPhase("idle");
    setOutcome(null);
  }

  const status = { idle: null, listening: `Listening… (stops after ${MAX_RECORDING_MS / 1000} s)`, transcribing: "Transcribing…", understanding: "Understanding…" }[phase];
  return (
    <section className="panel" aria-labelledby="ws-command-h">
      <h2 id="ws-command-h">Ask the assistant</h2>
      <form
        className="command-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim() && !busy) void ask({ text: text.trim() });
        }}
      >
        <label htmlFor="ws-command" className="visually-hidden">Instruction for the assistant</label>
        <input id="ws-command" value={text} maxLength={500} disabled={busy || phase === "listening"} placeholder="e.g. show documents that need review" onChange={(e) => setText(e.target.value)} />
        <button className="btn" type="submit" disabled={busy || phase === "listening" || !text.trim()}>
          Ask
        </button>
        {phase === "listening" ? (
          <>
            <button className="btn primary" type="button" onClick={() => void stopAndSend()}>Stop and send</button>
            <button className="btn link" type="button" onClick={discard}>Discard</button>
          </>
        ) : (
          <button className="btn" type="button" disabled={busy || !micOk} onClick={() => void startListening()} title={micOk ? undefined : "No microphone access in this browser"}>
            Speak
          </button>
        )}
      </form>
      <p className="small muted">
        {micOk ? "Type or speak. Speaking works only when speech is turned on for this installation." : "Microphone not available in this browser — type the instruction instead."}{" "}
        Examples: “show documents that need review”, “read this document”, “upload a document”.
      </p>
      {status && <p className="small" role="status">{status}</p>}
      {error && <ErrorNote error={error} />}
      {outcome && (
        <div className={`banner ${outcome.status === "unsupported" ? "warning" : "info"}`} role="status">
          {"transcript" in outcome && outcome.transcript && <div className="small">{transcriptLabel(spoken)} “{outcome.transcript}”</div>}
          {workspaceMessage(outcome)}
          {outcome.status === "read_offered" && onRead && (
            <div className="actions">
              <button className="btn primary" type="button" disabled={busy} onClick={() => { setOutcome(null); void onRead(); }}>
                Read document
              </button>
              <button className="btn" type="button" onClick={() => setOutcome(null)}>
                Not now
              </button>
            </div>
          )}
          {outcome.status === "read_offered" && <span className="hint">Nothing has been read yet. Reading starts only when you press “Read document”.</span>}
        </div>
      )}
    </section>
  );
}
