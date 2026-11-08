"use client";

import { ConfirmDialog } from "./confirm-dialog";
import type { QuantityWords } from "./conversation-text";

export interface Choice {
  value: string;
  label: string;
}

/**
 * One question with a fixed set of answers, from the server (D-096, D-098): which of two quantities, or which line. These
 * are the only answers: there is no field and no keyboard, and every valid line is shown, however many there are. It
 * decides nothing itself: an answer goes through the same validation, audit and confirmation as any change. While one is
 * being worked on every control is held, so it can happen once.
 */
export function ChoiceDialog({
  words,
  title,
  about,
  options,
  lines = false,
  chosen,
  busy,
  listening = false,
  error,
  onChoose,
  onListen,
  onCancel,
  endLabel,
  onEnd,
}: {
  words: QuantityWords;
  title: string;
  /** The line it is for, when the server could name it. */
  about?: string;
  options: Choice[];
  /** Answers that are lines ("Colgate — Raju General Store") rather than numbers. */
  lines?: boolean;
  /** The answer being worked on. */
  chosen: string | null;
  /** An answer is being worked on. */
  busy: boolean;
  listening?: boolean;
  error?: string | null;
  onChoose: (value: string) => void;
  /** Listen for the answer again; absent when it cannot be spoken. */
  onListen?: () => void;
  onCancel: () => void;
  /** Ends the whole conversation, for as long as one is running (D-101). */
  endLabel?: string;
  onEnd?: () => void;
}) {
  return (
    <ConfirmDialog title={title} question={about ?? ""} cancelLabel={words.back} focusField footnote={null} busy={busy} onCancel={onCancel}>
      <div className={`quantity-options${lines ? " lines" : ""}`} role="group" aria-label={title}>
        {options.map((o, i) => {
          const [name, place] = lines ? o.label.split(" — ") : [o.label];
          return (
            <button
              key={o.value}
              type="button"
              data-first-choice={i === 0 ? "" : undefined}
              className={`quantity-option${chosen === o.value ? " selected" : ""}`}
              aria-label={o.label}
              aria-pressed={chosen === o.value}
              disabled={busy}
              onClick={() => onChoose(o.value)}
            >
              {place ? (
                <>
                  <span className="choice-name">{name}</span>
                  <span className="choice-place">{place}</span>
                </>
              ) : (
                o.label
              )}
            </button>
          );
        })}
      </div>
      <div className="quantity-state" role="status" aria-live="polite">
        {busy ? (
          <p className="small muted">{chosen && !lines ? words.saving : words.checking}</p>
        ) : listening ? (
          <p className="small muted"><span className="convo-dot" aria-hidden="true" /> {words.listening}</p>
        ) : error ? (
          <p className="quantity-error">{error}</p>
        ) : null}
        {!busy && !listening && onListen && <button type="button" className="btn link" onClick={onListen}>{words.speak}</button>}
        {onEnd && <button type="button" className="btn link vf-dialog-end" onClick={onEnd}>{endLabel}</button>}
      </div>
    </ConfirmDialog>
  );
}
