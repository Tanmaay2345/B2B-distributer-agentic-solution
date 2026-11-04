"use client";

import type { AuditEvent } from "@/domain/types";
import { transcriptLabel } from "./assistant";
import { isRevertible, viaLabel } from "./workflow";

/** How a change arrived, shown as a tag (D-072): spoken and typed commands are never shown alike (D-071). */
const VIA_TAG: Record<string, string> = { voice: "Spoken", text_command: "Typed", manual: "In app", system: "Automatic" };
/** Undo of an earlier change (a field restored to its previous value). */
const isUndo = (e: AuditEvent) => e.action === "restore_field" || e.action === "restore_row" || e.action === "revert";
/** The words of a command, kept on its proposal event. */
const commandText = (e: AuditEvent) => {
  const after = e.after as { transcript?: unknown; via?: unknown } | null;
  return e.action === "proposal_created" && typeof after?.transcript === "string" && after.transcript ? { text: after.transcript, spoken: after.via === "voice" } : null;
};

/**
 * The append-only audit trail of a document or draft (GET /api/batches/:id/audit,
 * GET /api/orders/:id). "Undo" only asks the server for a revert proposal; the
 * change is applied after the employee confirms it (D-021).
 */
export function ActivityPanel({
  events,
  title = "Activity",
  onRevert,
  disabled = false,
}: {
  events: AuditEvent[];
  title?: string;
  /** Omit when changes are no longer possible (e.g. after approval). */
  onRevert?: (event: AuditEvent) => void;
  disabled?: boolean;
}) {
  return (
    <details className="panel" open={events.length <= 8}>
      <summary>{title} ({events.length})</summary>
      {events.length === 0 ? (
        <p className="small muted">No recorded activity.</p>
      ) : (
        <ol className="small activity">
          {[...events].reverse().map((e) => (
            <li key={e.id}>
              <span className={`via-tag ${e.actor.via}`}>{VIA_TAG[e.actor.via] ?? e.actor.via}</span>
              {isUndo(e) && <span className="via-tag">Undo</span>}
              {new Date(e.at).toLocaleString("en-IN")} — {e.summary}{" "}
              <span className="muted">
                ({e.actor.userId} via {viaLabel(e.actor.via)}
                {e.revision !== null ? `, revision ${e.revision}` : ""})
              </span>
              {commandText(e) && (
                <span className="muted">
                  {" "}
                  {transcriptLabel(commandText(e)!.spoken)} “{commandText(e)!.text}”
                </span>
              )}
              {onRevert && isRevertible(e) && (
                <>
                  {" "}
                  <button className="btn link" disabled={disabled} onClick={() => onRevert(e)} aria-label={`Undo: ${e.summary}`}>
                    Undo
                  </button>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
