"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BatchStatus } from "@/domain/types";
import { ACCEPT, checkFile, formatSize } from "@/domain/upload";
import type { ApiError } from "./api";
import { SignInPrompt } from "./assistant";
import { ConfirmDialog } from "./confirm-dialog";
import { StatusStepper } from "./status";
import { recoveryHint } from "./workflow";
import { conversationHref, documentHref } from "./opening";
import { STAGE_LABEL, type UploadSide } from "@/domain/document-stages";

/** What the upload screen needs from the backend (the page passes the real API calls). */
export interface UploadDeps {
  /** POST /api/batches (multipart "file"), which also starts reading (D-083); `onProgress` gets 0–1 of the file sent. */
  upload(file: File, onProgress?: (fraction: number) => void): Promise<unknown>;
  /** GET /api/batches/:id — the document's real processing state. */
  status(batchId: string): Promise<DocumentStatus>;
  /**
   * POST /api/batches/:id/extract — read the document (first time, or again after a failed or
   * stuck read). Rejects with PAID_CONFIRMATION_REQUIRED when the reader is a paid service and
   * `allowPaid` was not given; nothing is read then.
   */
  read(batchId: string, opts?: { allowPaid?: boolean }): Promise<unknown>;
  /** POST /api/batches/:id/manual — continue by typing the order in. */
  manual(batchId: string): Promise<unknown>;
  /** Gets ready ahead of the Upload click (a demo visitor's pass); never required, never fails the upload. */
  prepare?(): void;
}

/** The subset of GET /api/batches/:id this screen uses. */
export interface DocumentStatus {
  batch: {
    id: string;
    status: BatchStatus;
    document: { originalName: string; sizeBytes: number };
    extraction: { error: string | null; demo: boolean; provider: string } | null;
    edits: { action?: string }[];
  };
  canRetryExtraction: boolean;
}

type Failure = { code?: string; message: string; batchId?: string };
/** No answer reached the browser, so the server may have stored the file anyway. */
const UNCONFIRMED = new Set(["NETWORK", "MALFORMED"]);
type State =
  | { step: "empty"; problem?: Failure }
  | { step: "selected"; file: File }
  | { step: "uploading"; file: File; progress: number | null }
  | { step: "upload_failed"; file: File; error: Failure }
  | { step: "tracking"; batchId: string; doc: DocumentStatus | null; pollError: Failure | null; recovered?: "lost_answer" | "duplicate"; refused?: { code?: string; message: string } };

/** Being read right now. A document stays "uploaded" only when reading was refused or it predates D-083. */
const PROCESSING = new Set<BatchStatus>(["extracting"]);

/**
 * Upload Doc screen [layout from Figma 442:2; upload states are not drawn in the
 * design and use its palette]. Every state shown comes from the backend: nothing is
 * marked uploaded before POST /api/batches answers, nothing is marked processed
 * before GET /api/batches/:id says so.
 */
export function UploadPanel({
  deps,
  initialBatchId = null,
  onUploaded,
  pollMs = 1500,
  onReadDone,
  onReadingStarted,
  onExisting,
  voice = null,
}: {
  deps: UploadDeps;
  /** Reading finished while this card watched it (→ in review): the page moves on to the retailer tables (D-083). */
  onReadDone?: (batchId: string) => void;
  /** Continue tracking a document after a reload (the page keeps its id in the URL). */
  initialBatchId?: string | null;
  onUploaded?: (batchId: string | null) => void;
  pollMs?: number;
  /** The server started reading the upload (D-083): the page moves to where the document is shown being organised. */
  onReadingStarted?: (batchId: string, jobId?: string | null) => void;
  /**
   * The file was already stored (a duplicate, or an earlier attempt whose answer was lost): the page moves on to that
   * document on the Retailer page (2026-11-16: it used to stay here, so no animation and no voice). Nothing is read
   * again and no job is created. Without it, the card tracks the document here as before.
   */
  onExisting?: (batchId: string, reason: "duplicate" | "lost_answer") => void;
  /**
   * D-159: a voice request running on this card (the Upload page's host): its button (Choose File, or the file being
   * prepared and sent) replaces the card's own, and its steps (the search, the confirmation) show inside the card.
   */
  voice?: { button: React.ReactNode; panel: React.ReactNode } | null;
}) {
  const [state, setState] = useState<State>(initialBatchId ? { step: "tracking", batchId: initialBatchId, doc: null, pollError: null } : { step: "empty" });
  const [over, setOver] = useState(false);
  const [acting, setActing] = useState(false);
  const inFlight = useRef(false); // blocks a second submission before React re-renders
  const input = useRef<HTMLInputElement>(null);

  // Follow the URL (reload, sidebar link, browser back) without discarding a file the user just chose.
  useEffect(() => {
    setState((s) => {
      if (initialBatchId) return s.step === "tracking" && s.batchId === initialBatchId ? s : { step: "tracking", batchId: initialBatchId, doc: null, pollError: null };
      return s.step === "tracking" ? { step: "empty" } : s;
    });
  }, [initialBatchId]);

  const choose = (file: File | undefined | null) => {
    if (!file || inFlight.current) return;
    const check = checkFile(file);
    if (check.ok) deps.prepare?.();
    setState(check.ok ? { step: "selected", file } : { step: "empty", problem: { code: check.code, message: `${file.name}: ${check.message}` } });
  };

  async function send(file: File) {
    if (inFlight.current) return;
    inFlight.current = true;
    // A retry after an unanswered attempt may find that attempt's stored copy (duplicate).
    const retryOfUnconfirmed = state.step === "upload_failed" && state.file === file && UNCONFIRMED.has(state.error.code ?? "");
    setState({ step: "uploading", file, progress: null });
    try {
      const data = (await deps.upload(file, (f) =>
        setState((s) => (s.step === "uploading" && s.file === file ? { ...s, progress: f } : s)),
      )) as { batchId?: unknown; status?: unknown; jobId?: unknown; readRefused?: { code?: string; message: string } } | null;
      if (!data || typeof data.batchId !== "string" || !data.batchId) {
        // The server answered, but not with a document id: the file may or may not have been stored.
        setState({ step: "upload_failed", file, error: { code: "MALFORMED", message: "The server's reply could not be understood. The file may already be saved — check Documents before uploading it again." } });
        return;
      }
      setState({ step: "tracking", batchId: data.batchId, doc: null, pollError: null, refused: data.readRefused });
      if (data.status === "extracting" && onReadingStarted) onReadingStarted(data.batchId, typeof data.jobId === "string" ? data.jobId : null);
      else onUploaded?.(data.batchId);
    } catch (e) {
      const err = e as ApiError;
      const existing = err.details?.batchId as string | undefined;
      if (err.code === "DUPLICATE_DOCUMENT" && existing) {
        // Same file already stored: follow that document instead of failing. Nothing is read or added a second time.
        const reason = retryOfUnconfirmed ? "lost_answer" : "duplicate";
        setState({ step: "tracking", batchId: existing, doc: null, pollError: null, recovered: reason });
        if (onExisting) onExisting(existing, reason);
        else onUploaded?.(existing);
        return;
      }
      setState({ step: "upload_failed", file, error: { code: err.code, message: err.message, batchId: existing } });
    } finally {
      inFlight.current = false;
    }
  }

  const trackingId = state.step === "tracking" ? state.batchId : null;
  const docStatus = state.step === "tracking" ? state.doc?.batch.status : undefined;

  const refresh = useCallback(async () => {
    if (!trackingId) return;
    try {
      const doc = await deps.status(trackingId);
      setState((s) => (s.step === "tracking" && s.batchId === trackingId ? { ...s, doc, pollError: null } : s));
    } catch (e) {
      const err = e as ApiError;
      setState((s) => (s.step === "tracking" && s.batchId === trackingId ? { ...s, pollError: { code: err.code, message: err.message } } : s));
    }
  }, [deps, trackingId]);

  useEffect(() => {
    if (!trackingId) return;
    refresh();
  }, [trackingId, refresh]);

  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const before = lastStatus.current;
    lastStatus.current = docStatus;
    // Seen here going from not-read or being-read to in review (a fast reader can skip "extracting" between polls).
    if (trackingId && (before === "uploaded" || before === "extracting") && docStatus === "in_review") onReadDone?.(trackingId);
  }, [trackingId, docStatus, onReadDone]);

  // Poll only while the backend reports the document as still being read.
  useEffect(() => {
    if (!trackingId || (docStatus !== undefined && !PROCESSING.has(docStatus))) return;
    const t = setInterval(refresh, pollMs);
    return () => clearInterval(t);
  }, [trackingId, docStatus, refresh, pollMs]);

  async function act(fn: () => Promise<unknown>) {
    if (acting) return;
    setActing(true);
    try {
      await fn();
    } catch (e) {
      const err = e as ApiError;
      setState((s) => (s.step === "tracking" ? { ...s, pollError: { code: err.code, message: err.message } } : s));
    } finally {
      setActing(false);
      await refresh();
    }
  }

  const reset = () => {
    setState({ step: "empty" });
    onUploaded?.(null);
    if (input.current) input.current.value = "";
  };

  const busy = state.step === "uploading";
  return (
    <section aria-labelledby="upload-h">
      {/* Figma 1116:1364 "Container Page" (updated 2026-11-28): the 24 px document icon and the title as drawn. */}
      <h1 id="upload-h" className="page-title upload-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/document-title.png" alt="" width={24} height={24} />
        Upload Invoice Document
      </h1>

      {state.step !== "tracking" && (
        <div
          className={`upload-drop${over ? " over" : ""}`}
          data-upload-card
          onDragOver={(e) => {
            e.preventDefault();
            if (!busy && !voice) setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            if (!busy && !voice) choose(e.dataTransfer.files?.[0]);
          }}
          aria-describedby="upload-rules"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="upload-cloud" src="/figma/upload-to-the-cloud.png" alt="" width={72} height={72} />
          <input ref={input} id="file" type="file" accept={ACCEPT} className="visually-hidden" tabIndex={-1} onChange={(e) => choose(e.target.files?.[0])} disabled={busy} />
          {voice ? (
            voice.button
          ) : state.step === "uploading" ? (
            <UploadButton side={{ phase: "uploading", fraction: state.progress }} />
          ) : state.step === "upload_failed" ? (
            <UploadButton side={{ phase: "failed", at: "uploading", message: state.error.message }} />
          ) : (
            <UploadButton onChoose={() => input.current?.click()} disabled={busy} />
          )}
          {voice?.panel && <div className="upload-drop-panel">{voice.panel}</div>}
        </div>
      )}
      {state.step !== "tracking" && (
        <p id="upload-rules" className="small muted upload-rules">
          Drag a file onto the card, or choose it. JPEG, PNG or WEBP photo, or PDF scan, up to 4 MB · uploading sends it to the reading service, which organises it for you · nothing is approved or sent to Diamond
        </p>
      )}

      {state.step === "empty" && state.problem && (
        <div className="banner error upload-card" role="alert">
          {state.problem.message}
          <span className="hint">Choose a different file.</span>
        </div>
      )}

      {(state.step === "selected" || state.step === "uploading" || state.step === "upload_failed") && (
        <div className={`card upload-card${state.step === "upload_failed" ? " error" : ""}`} aria-live="polite" aria-busy={busy}>
          <div className="file">
            <span>{state.file.name}</span>
            <span className="meta">{formatSize(state.file.size)}</span>
          </div>
          {state.step === "uploading" && (
            <p className="muted" style={{ margin: 0 }}>
              <span className="spinner" aria-hidden="true" />{" "}
              {state.progress !== null ? `Uploading… ${Math.round(state.progress * 100)}% sent — do not close this page.` : "Uploading… do not close this page."}
            </p>
          )}
          {state.step === "upload_failed" && (
            <div role="alert">
              <strong>Upload failed.</strong> {state.error.message}
              {/* Signed out (D-063/D-064): offer sign-in right here instead of a dead end. */}
              {state.error.code === "UNAUTHENTICATED" ? <SignInPrompt what="and upload documents" /> : recoveryHint(state.error.code) && <span className="hint">{recoveryHint(state.error.code)}</span>}
              {state.error.batchId && (
                <span className="hint">
                  <Link href={documentHref(state.error.batchId)}>Open the existing upload in Retailers</Link>
                </span>
              )}
            </div>
          )}
          <div className="actions">
            {state.step !== "upload_failed" ? (
              <button type="button" className="btn primary" onClick={() => send(state.file)} disabled={busy}>
                {busy ? "Uploading…" : "Upload"}
              </button>
            ) : (
              state.error.code !== "DUPLICATE_DOCUMENT" &&
              state.error.code !== "UNSUPPORTED_TYPE" &&
              state.error.code !== "FILE_TOO_LARGE" &&
              state.error.code !== "EMPTY_FILE" && (
                <button type="button" className="btn primary" onClick={() => send(state.file)}>
                  Try again
                </button>
              )
            )}
            <button type="button" className="btn" onClick={reset} disabled={busy}>
              Choose another file
            </button>
          </div>
        </div>
      )}

      {state.step === "tracking" && <Tracking state={state} acting={acting} deps={deps} act={act} refresh={refresh} reset={reset} />}
    </section>
  );
}

function Tracking({
  state,
  acting,
  deps,
  act,
  refresh,
  reset,
}: {
  state: Extract<State, { step: "tracking" }>;
  acting: boolean;
  deps: UploadDeps;
  act: (fn: () => Promise<unknown>) => Promise<void>;
  refresh: () => Promise<void>;
  reset: () => void;
}) {
  const { doc, batchId, pollError, recovered } = state;
  const status = doc?.batch.status;
  /** The server asked for confirmation because the reader is a paid external service. */
  const [paidAsk, setPaidAsk] = useState<string | null>(null);
  /**
   * Why reading was refused (e.g. paid reading is off in the demo workspace, D-064). Kept here, not in the poll
   * error, because the status refresh that follows every action clears that one and the refusal was never seen.
   */
  const [readRefused, setReadRefused] = useState<{ code?: string; message: string } | null>(state.refused ?? null);
  /** Start reading (D-045). Only on this explicit action; the server claims the document before answering. */
  const read = (allowPaid = false) =>
    act(async () => {
      setReadRefused(null);
      try {
        await deps.read(batchId, { allowPaid });
        setPaidAsk(null);
      } catch (e) {
        const err = e as ApiError;
        if (err.code === "PAID_CONFIRMATION_REQUIRED") {
          setPaidAsk(err.message); // nothing was read; ask first
          return;
        }
        if (err.code === "FEATURE_DISABLED" || err.code === "UNAUTHENTICATED" || err.code === "RATE_LIMITED" || err.code === "SERVICE_UNAVAILABLE" || err.code === "DOCUMENT_NOT_ACCEPTED") {
          setPaidAsk(null);
          setReadRefused({ code: err.code, message: err.message }); // nothing was read; say why and offer manual entry
          return;
        }
        throw err;
      }
    });
  const manual = doc?.batch.edits.some((e) => e.action === "manual_entry_started") ?? false;
  const stuck = status === "extracting" && doc?.canRetryExtraction;
  const tone = status === "extraction_failed" || status === "cancelled" || stuck ? " error" : status === "in_review" || status === "populated" ? "" : " neutral";

  return (
    <div className={`card upload-card${tone}`} aria-live="polite">
      {doc && (
        <div className="file">
          <span>{doc.batch.document.originalName}</span>
          <span className="meta">{formatSize(doc.batch.document.sizeBytes)}</span>
        </div>
      )}
      {status && <StatusStepper status={status} manual={manual} />}
      {recovered === "duplicate" && (
        <p style={{ margin: 0 }}>
          <strong>This document is already here.</strong> The same file was uploaded before, so it was not read or added again.
        </p>
      )}
      {recovered === "lost_answer" && (
        <p className="small muted" style={{ margin: 0 }}>
          The server already had this exact file (the earlier attempt probably reached it before the connection dropped), so this is that stored copy — nothing was uploaded twice.
        </p>
      )}

      {!doc && !pollError && (
        <p className="muted" style={{ margin: 0 }}>
          <span className="spinner" aria-hidden="true" /> Uploaded. Checking its status…
        </p>
      )}
      {status && PROCESSING.has(status) && !stuck && (
        <p style={{ margin: 0 }}>
          <span className="spinner" aria-hidden="true" /> Upload successful. Reading the document… this usually takes under a minute. If the reading service is busy, this page says so and you can retry or enter the order manually.
        </p>
      )}
      {status === "uploaded" && (
        <p style={{ margin: 0 }}>
          <strong>Upload successful.</strong> The document is stored. It has not been read yet.
          <span className="hint">Nothing is approved and no order is created by reading.</span>
        </p>
      )}
      {paidAsk && (
        <ConfirmDialog
          question="Read this document with a paid service?"
          details={[paidAsk, "The document is sent to that external service and the reading is charged."]}
          confirmLabel="Read with paid service"
          cancelLabel="Don't read"
          busy={acting}
          onConfirm={() => void read(true)}
          onCancel={() => setPaidAsk(null)}
        />
      )}
      {readRefused && status === "uploaded" && (
        <p role="alert" style={{ margin: 0 }}>
          <strong>Not read.</strong> {readRefused.message}
          {readRefused.code === "UNAUTHENTICATED" && <SignInPrompt what="and read documents" />}
        </p>
      )}
      {stuck && <p role="alert" style={{ margin: 0 }}>Reading did not finish (the server may have restarted). Retry it or enter the order manually.</p>}
      {status === "extraction_failed" && (
        <p role="alert" style={{ margin: 0 }}>
          <strong>The document was uploaded but could not be read.</strong> {doc?.batch.extraction?.error ?? "Unknown reason."}
        </p>
      )}
      {status === "in_review" && (
        <p style={{ margin: 0 }}>
          <strong>Ready for review.</strong> Nothing is approved yet — check every value against the paper before approving.
          {doc?.batch.extraction?.demo && <span className="hint">Test data: the values are this synthetic slip&apos;s answer key, not an AI reading.</span>}
        </p>
      )}
      {status === "populated" && <p style={{ margin: 0 }}>This document was reviewed and approved; its draft orders exist.</p>}
      {status === "cancelled" && <p style={{ margin: 0 }}>This upload was cancelled. Nothing was populated.</p>}
      {pollError && (
        <p role="alert" style={{ margin: 0 }}>
          Could not get the current status: {pollError.message}
          {recoveryHint(pollError.code) && <span className="hint">{recoveryHint(pollError.code)}</span>}
        </p>
      )}

      <div className="actions">
        {status === "uploaded" && (
          <button type="button" className="btn primary" disabled={acting} onClick={() => void read()}>
            {acting ? "Starting…" : "Read document"}
          </button>
        )}
        {status === "uploaded" && readRefused && readRefused.code !== "UNAUTHENTICATED" && (
          <button type="button" className="btn primary" disabled={acting} onClick={() => act(() => deps.manual(batchId))}>
            Enter manually instead
          </button>
        )}
        {status === "in_review" && (
          <Link className="btn" href={conversationHref(batchId)}>
            Talk to the assistant
          </Link>
        )}
        {(status === "uploaded" || status === "in_review" || status === "populated") && (
          <Link className={`btn${status === "uploaded" ? "" : " primary"}`} href={documentHref(batchId)}>
            Open in Retailers
          </Link>
        )}
        {(status === "extraction_failed" || stuck) && doc?.canRetryExtraction && (
          <>
            <button type="button" className="btn primary" disabled={acting} onClick={() => void read()}>
              Retry reading
            </button>
            <button type="button" className="btn" disabled={acting} onClick={() => act(() => deps.manual(batchId))}>
              Enter manually instead
            </button>
          </>
        )}
        {pollError && (
          <button type="button" className="btn" onClick={() => refresh()}>
            Check status again
          </button>
        )}
        {status && PROCESSING.has(status) && !stuck ? null : (
          <button type="button" className="btn" onClick={reset} disabled={acting}>
            Upload another document
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * D-159, Figma 1116:1364 → 1117:2457 → 1116:1450…1116:1742: the card's button. "Choose File" (the person's click opens
 * the browser's picker), then — in its place — the file's real upload stage: preparing, the bytes sent (the strip fills
 * bottom-up with the fraction the browser reports), received only once the server has answered. A failed upload says
 * so on the stage it stopped at. Nothing here moves on a timer.
 */
export function UploadButton({ side = null, onChoose, disabled = false }: { side?: UploadSide | null; onChoose?: () => void; disabled?: boolean }) {
  if (!side) {
    return (
      <button type="button" className="upload-choose" data-upload-choose onClick={onChoose} disabled={disabled}>
        Choose File
      </button>
    );
  }
  const filled = side.phase === "received" ? 1 : side.phase === "uploading" ? Math.min(1, Math.max(0, side.fraction ?? 0)) : 0;
  const text =
    side.phase === "preparing"
      ? STAGE_LABEL.preparing
      : side.phase === "uploading"
        ? `${STAGE_LABEL.uploading}${side.fraction === null ? "" : ` ${Math.round(Math.min(1, Math.max(0, side.fraction)) * 100)}%`}`
        : side.phase === "received"
          ? STAGE_LABEL.received
          : `${STAGE_LABEL[side.at]} — stopped`;
  return (
    <div className={`upload-progress ${side.phase}`} data-upload-choose data-upload-stage={side.phase} role="status" aria-live="polite">
      <span className="upload-progress-strip" aria-hidden="true">
        <span className="upload-progress-strip-fill" style={{ height: `${Math.round(filled * 1000) / 10}%` }} />
      </span>
      <span className="upload-progress-text">{text}</span>
    </div>
  );
}
