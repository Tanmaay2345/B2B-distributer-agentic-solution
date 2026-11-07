"use client";

import { ConfirmDialog } from "./confirm-dialog";
import type { QuantityWords } from "./conversation-text";

/**
 * Which of two quantities was meant (D-096). The numbers are the server's own, and the only answers: there is no field and
 * no keyboard. It decides nothing itself: a tap, or a spoken answer the server has matched, goes through the same
 * validation, audit and save as any change. While one is being worked on every control is held, so it can happen once.
 */
export function QuantityDialog({
  words,
  about,
  options,
  chosen,
  busy,
  listening,
  error,
  onChoose,
  onListen,
  onCancel,
}: {
  words: QuantityWords;
  /** The line it is for, as the server named it. */
  about: string;
  options: [string, string];
  /** The number being saved. */
  chosen: string | null;
  /** A choice or a spoken answer is being worked on. */
  busy: boolean;
  listening: boolean;
  error?: string | null;
  onChoose: (value: string) => void;
  /** Listen for the answer again; absent when the microphone cannot be used. */
  onListen?: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog title={words.title} question={about} cancelLabel={words.back} focusField footnote={null} busy={busy} onCancel={onCancel}>
      <div className="quantity-options" role="group" aria-label={words.title}>
        {options.map((n, i) => (
          <button
            key={n}
            type="button"
            data-first-choice={i === 0 ? "" : undefined}
            className={`quantity-option${chosen === n ? " selected" : ""}`}
            aria-pressed={chosen === n}
            disabled={busy}
            onClick={() => onChoose(n)}
          >
            {n}
          </button>
        ))}
      </div>
      <div className="quantity-state" role="status" aria-live="polite">
        {busy ? (
          <p className="small muted">{chosen ? words.saving : words.checking}</p>
        ) : listening ? (
          <p className="small muted"><span className="convo-dot" aria-hidden="true" /> {words.listening}</p>
        ) : error ? (
          <p className="quantity-error">{error}</p>
        ) : null}
        {!busy && !listening && onListen && <button type="button" className="btn link" onClick={onListen}>{words.speak}</button>}
      </div>
    </ConfirmDialog>
  );
}
