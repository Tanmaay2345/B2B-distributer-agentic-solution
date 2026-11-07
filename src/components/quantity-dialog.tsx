"use client";

import { useId, useState } from "react";
import { checkQuantityEntry, MAX_QUANTITY } from "@/domain/review";
import { ConfirmDialog } from "./confirm-dialog";
import type { QuantityWords } from "./conversation-text";

/**
 * Asks for a quantity the assistant could not read with confidence (D-095). It decides nothing: what is typed goes back
 * as the answer to the server's question, through the same validation, audit and save as a spoken change. Numbers that
 * were heard are offered, and tapping one only fills the field; nothing is filled in by itself, and nothing is sent
 * until the button is pressed. `error` is the server's own refusal, when it had one.
 */
export function QuantityDialog({
  words,
  about,
  heard = [],
  error,
  onConfirm,
  onCancel,
}: {
  words: QuantityWords;
  /** The line it is for, as the server named it. */
  about: string;
  heard?: string[];
  error?: string | null;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}) {
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const shown = problem ?? error ?? null;

  function submit() {
    const entry = checkQuantityEntry(value);
    if (entry.ok) return onConfirm(entry.value);
    setProblem(entry.reason === "too_large" ? words.tooLarge(MAX_QUANTITY) : words[entry.reason]);
  }

  return (
    <ConfirmDialog title={words.title} question={words.hint} confirmLabel={words.confirm} cancelLabel={words.back} confirmClass="primary" focusField footnote={null} busy={false} onConfirm={submit} onCancel={onCancel}>
      {about && <p className="small muted">{about}</p>}
      <div className="quantity-field">
        <label htmlFor={inputId}>{words.label}</label>
        <input
          id={inputId}
          inputMode="decimal"
          autoComplete="off"
          maxLength={20}
          value={value}
          aria-invalid={Boolean(shown)}
          aria-describedby={shown ? errorId : undefined}
          onChange={(e) => {
            setValue(e.target.value);
            setProblem(null);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            submit();
          }}
        />
        {shown && <p id={errorId} className="quantity-error" role="alert">{shown}</p>}
      </div>
      {heard.length > 0 && (
        <div className="quantity-heard" role="group" aria-label={words.heard}>
          <span className="small muted">{words.heard}</span>
          {heard.map((n) => (
            <button
              key={n}
              type="button"
              className="btn key"
              onClick={() => {
                setValue(n);
                setProblem(null);
              }}
            >
              {n}
            </button>
          ))}
        </div>
      )}
    </ConfirmDialog>
  );
}
