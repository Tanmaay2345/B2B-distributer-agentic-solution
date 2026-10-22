"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, STATUS_LABEL, api, postJson } from "@/components/api";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AgentPanel, IssuesPanel, OrderForms, ReviewEditor } from "@/components/review";
import { VoiceAssistant } from "@/components/voice-assistant";
import type { Proposal } from "@/domain/actions";
import type { ReviewOp } from "@/domain/review";
import type { BatchView } from "@/server/service";

const POLL_STATUSES = new Set(["uploaded", "extracting"]);

export default function BatchPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const base = `/api/batches/${id}`;
  const [view, setView] = useState<BatchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  /** A destructive edit waiting for the employee's decision in the in-page dialog. */
  const [pending, setPending] = useState<Proposal | null>(null);
  const [askCancelUpload, setAskCancelUpload] = useState(false);
  /** Line the employee last clicked or focused; voice commands can call it "this product". */
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  /** Control that opened a confirmation, so keyboard focus can return to it afterwards. */
  const trigger = useRef<HTMLElement | null>(null);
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
      setError((e as Error).message);
    }
  }, [base]);

  useEffect(() => {
    load();
  }, [load]);

  const status = view?.batch.status;
  useEffect(() => {
    if (!status || !POLL_STATUSES.has(status)) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [status, load]);

  /** Runs an action; on concurrency conflicts reloads so the user sees the current truth. */
  async function act(fn: () => Promise<BatchView>, rethrow = false) {
    setBusy(true);
    setError(null);
    try {
      setView(await fn());
    } catch (e) {
      const err = e as ApiError;
      if (err.code === "STALE_REVISION" || err.code === "CONFLICT") await load();
      if (rethrow && err.code === "INVALID_EDIT") throw err; // shown inline next to the field
      setError(err.message);
      if (rethrow) throw err;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Field edits apply immediately. Destructive edits (delete/move line, remove retailer)
   * come back as a server-side proposal that must be confirmed (D-021, P-016).
   */
  const runOp = (op: ReviewOp) => {
    trigger.current = document.activeElement as HTMLElement | null;
    return act(async () => {
      const result = await postJson<BatchView | { status: "proposal_created"; proposal: Proposal }>(`${base}/edits`, {
        op,
        expectedRevision: view!.batch.revision,
      });
      if (!("status" in result && result.status === "proposal_created")) return result as BatchView;
      setPending(result.proposal); // nothing has changed yet; the in-page dialog asks first
      return view!;
    }, true);
  };

  /** Applies (confirm) or discards (cancel) the pending proposal on the server. */
  const decide = (confirmChange: boolean) => {
    const proposal = pending;
    if (!proposal) return;
    return act(async () => {
      try {
        const decision = await postJson<{ view: BatchView }>(`${base}/proposals/${proposal.id}/${confirmChange ? "confirm" : "reject"}`, {});
        return decision.view;
      } finally {
        setPending(null);
      }
    });
  };

  if (!view) {
    return error ? <div className="banner error" role="alert">{error}</div> : <p className="muted">Loading…</p>;
  }

  const { batch, issues, proposed, orders, metrics } = view;
  const isPdf = batch.document.mimeType === "application/pdf";
  const focusedLine = batch.review?.rows.find((r) => r.id === focusedRowId);
  const focusedRow = focusedLine
    ? {
        id: focusedLine.id,
        label: [focusedLine.productName.value ?? focusedLine.productName.raw ?? "(unnamed product)", batch.review!.groups.find((g) => g.id === focusedLine.groupId)?.retailerName.value ?? "unassigned"].join(" — "),
      }
    : null;
  const trackFocus = (e: React.SyntheticEvent) => {
    const row = (e.target as HTMLElement).closest?.("[data-row-id]");
    if (row) setFocusedRowId(row.getAttribute("data-row-id"));
  };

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
      <p className="small"><Link href="/">← All documents</Link></p>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
        <h1 style={{ fontSize: 18, margin: 0 }}>{batch.document.originalName}</h1>
        <span className={`badge ${batch.status}`} aria-live="polite">{STATUS_LABEL[batch.status]}</span>
        {batch.extraction?.demo && <span className="badge demo">DEMO DATA — document was not read</span>}
      </div>

      {error && <div className="banner error" role="alert">{error}</div>}
      {batch.extraction?.demo && (
        <div className="banner warning" role="note">
          {batch.extraction.provider === "synthetic"
            ? "Synthetic test mode: the values below are this test slip's answer key, not an AI reading of the image."
            : "Demo mode: the values below are built-in sample data, not read from your file."}{" "}
          No AI provider is enabled (see DESIGN.md D-014).
        </div>
      )}

      <div className="workspace">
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

        <div>
          {POLL_STATUSES.has(batch.status) && !view.canRetryExtraction && (
            <div className="banner info" role="status">Reading the document… this usually takes under a minute.</div>
          )}

          {view.canRetryExtraction && (
            <div className="panel">
              <div className="banner error" role="alert">
                {batch.status === "extracting"
                  ? "Extraction did not finish (the server may have restarted). You can retry it or enter the order manually."
                  : `Extraction failed: ${batch.extraction?.error ?? "unknown error"}`}
              </div>
              <div className="agent actions" style={{ display: "flex", gap: 8 }}>
                <button className="btn primary" disabled={busy} onClick={() => act(async () => { await postJson(`${base}/extract`, {}); return api<BatchView>(base); })}>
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

          {batch.status === "in_review" && batch.review && proposed && (
            <>
              <AgentPanel
                proposed={proposed}
                busy={busy}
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
              <VoiceAssistant batchId={id} focusedRow={focusedRow} disabled={busy} onView={setView} />
              <IssuesPanel issues={issues} />
              {batch.review.documentNotes.length > 0 && (
                <div className="banner info">
                  <strong>Notes from the document:</strong>
                  <ul className="small">{batch.review.documentNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>
                </div>
              )}
              <section className="panel" aria-labelledby="review-h" onFocusCapture={trackFocus} onClickCapture={trackFocus}>
                <h2 id="review-h" tabIndex={-1}>Review extracted information</h2>
                <p className="small muted">
                  Click a value to correct it. <span className="tag ai">AI</span> = read from the document,{" "}
                  <span className="tag manual">EDITED</span> = set by you, <span className="tag unclear">UNCLEAR</span> = could not be read
                  with confidence.
                </p>
                <ReviewEditor review={batch.review} issues={issues} disabled={busy} run={runOp} />
              </section>
            </>
          )}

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
              <OrderForms orders={orders} />
            </>
          )}

          {batch.edits.length > 0 && (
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
        </div>
      </div>
    </>
  );
}
