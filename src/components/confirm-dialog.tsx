"use client";

import { useEffect, useId, useRef } from "react";

/**
 * In-page confirmation for changes that remove or move order data (replaces the
 * browser's native confirm, which is not styleable, not testable and showed past-tense
 * wording). Accessible: role="alertdialog", labelled, focus starts on Cancel (the safe
 * choice), Escape cancels, Tab stays inside the dialog, focus returns afterwards.
 */
export function ConfirmDialog({
  question,
  details = [],
  confirmLabel,
  cancelLabel = "Cancel",
  busy,
  onConfirm,
  onCancel,
}: {
  question: string;
  details?: string[];
  confirmLabel: string;
  /** Label of the safe choice; change it when "Cancel" would be ambiguous (e.g. "Keep upload"). */
  cancelLabel?: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      if (!busy) onCancel();
    } else if (e.key === "Tab") {
      // Keep focus on the two buttons while the dialog is open.
      e.preventDefault();
      (document.activeElement === cancelRef.current ? confirmRef.current : cancelRef.current)?.focus();
    }
  }

  return (
    <div className="dialog-backdrop">
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId} onKeyDown={onKeyDown}>
        <h2 id={titleId}>Confirm change</h2>
        <p id={descId} className="dialog-question">{question}</p>
        {details.length > 0 && (
          <ul className="small muted">
            {details.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        )}
        <p className="small muted">Nothing changes unless you choose “{confirmLabel}”.</p>
        <div className="dialog-actions">
          <button ref={cancelRef} className="btn" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button ref={confirmRef} className="btn danger-solid" onClick={onConfirm} disabled={busy}>
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
