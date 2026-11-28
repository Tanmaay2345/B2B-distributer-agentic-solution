"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * In-page confirmation for changes that remove or move order data (replaces the
 * browser's native confirm, which is not styleable, not testable and showed past-tense
 * wording). Accessible: role="alertdialog", labelled, focus starts on Cancel (the safe
 * choice), Escape cancels, Tab stays inside the dialog, focus returns afterwards. A question that is not a warning
 * (`title`, `focusField`, no `onConfirm`) uses the same dialog: see ChoiceDialog.
 */
export function ConfirmDialog({
  question,
  details = [],
  confirmLabel,
  cancelLabel = "Cancel",
  busy,
  confirmDisabled = false,
  title = "Confirm change",
  focusField = false,
  footnote,
  onConfirm,
  onCancel,
  children,
}: {
  question: string;
  details?: string[];
  /** With no `onConfirm`: the dialog's own content is the answer, and it has no confirm button. */
  confirmLabel?: string;
  /** Label of the safe choice; change it when "Cancel" would be ambiguous (e.g. "Keep upload"). */
  cancelLabel?: string;
  busy: boolean;
  /** Keeps the confirm button disabled (e.g. until a required value is entered). */
  confirmDisabled?: boolean;
  title?: string;
  /** Starts on the dialog's own first choice rather than on Cancel: for a question and not a warning. */
  focusField?: boolean;
  /** Replaces the closing line; `null` leaves it out. */
  footnote?: ReactNode;
  onConfirm?: () => void;
  onCancel: () => void;
  /** Extra content between the question and the buttons (e.g. a value the employee must check). */
  children?: ReactNode;
}) {
  const titleId = useId();
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    (focusField ? boxRef.current?.querySelector<HTMLElement>("input, [data-first-choice]") : null)?.focus();
    if (!focusField) cancelRef.current?.focus();
    return () => previous?.focus?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as the dialog opens
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      if (!busy) onCancel();
    } else if (e.key === "Tab") {
      // Keep focus inside the dialog: cycle through its enabled controls.
      const items = [...(boxRef.current?.querySelectorAll<HTMLElement>("input, button") ?? [])].filter((el) => !(el as HTMLButtonElement).disabled);
      if (items.length === 0) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement as HTMLElement);
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    }
  }

  // 2026-11-28: rendered into <body>, not where the dialog is used. Inside `.main` the backdrop took the content width
  // cap (`.main > * { max-width: 1165px }`), so it dimmed only the left 1165 px of the window and left the right side
  // white. From <body> it covers the whole viewport whatever the page's layout (no inherited width, no containing block).
  const dialog = (
    <div className="dialog-backdrop">
      <div ref={boxRef} className="dialog" role={focusField ? "dialog" : "alertdialog"} aria-modal="true" aria-labelledby={titleId} aria-describedby={question ? descId : undefined} onKeyDown={onKeyDown}>
        <h2 id={titleId}>{title}</h2>
        {question && <p id={descId} className="dialog-question">{question}</p>}
        {details.length > 0 && (
          <ul className="small muted">
            {details.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        )}
        {children}
        {footnote === undefined ? <p className="small muted">Nothing changes unless you choose “{confirmLabel}”.</p> : footnote}
        <div className="dialog-actions">
          <button ref={cancelRef} className="btn" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          {onConfirm && (
            <button ref={confirmRef} className="btn danger-solid" onClick={onConfirm} disabled={busy || confirmDisabled}>
              {busy ? "Working…" : confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
