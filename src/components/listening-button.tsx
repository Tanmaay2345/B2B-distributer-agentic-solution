"use client";

import type { Ref } from "react";

/**
 * The Listening button, from the Figma component set ListeningEars (947:27065). Variant 1 when still; the four variants
 * loop only while the microphone is really recording. The words come from `voiceLabel`, so they say what is really
 * happening; `actionLabel` is what a click would do, when a click is possible.
 */
export function ListeningButton({ ref, label, recording, held, disabled, unavailable, actionLabel, expanded, onClick }: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  recording: boolean;
  held: boolean;
  disabled: boolean;
  unavailable: boolean;
  actionLabel: string;
  /** Set where the button opens the assistant rather than recording (Retailers, D-104): it then reports that, not a pressed state. */
  expanded?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      className={["vf-pill", recording ? "recording" : "", held ? "held" : "", unavailable ? "unavailable" : ""].filter(Boolean).join(" ")}
      disabled={disabled}
      aria-pressed={expanded === undefined ? recording : undefined}
      aria-expanded={expanded}
      aria-label={!label ? "Checking the microphone" : disabled || !actionLabel ? label : `${label}, ${actionLabel}`}
      onClick={onClick}
    >
      <span className="ear tl" aria-hidden="true" />
      <span className="ear tr" aria-hidden="true" />
      <span className="ear bl" aria-hidden="true" />
      <span className="ear br" aria-hidden="true" />
      <span className="ear l" aria-hidden="true" />
      <span className="ear r" aria-hidden="true" />
      {/* Remounted per wording, so a change fades in; the state is announced by the status line, not here. */}
      <span className="vf-pill-text" key={label} aria-hidden="true">{label}</span>
    </button>
  );
}
