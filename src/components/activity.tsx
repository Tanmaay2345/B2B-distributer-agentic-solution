"use client";

import type { AuditEvent } from "@/domain/types";
import { isRevertible, viaLabel } from "./workflow";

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
              {new Date(e.at).toLocaleString("en-IN")} — {e.summary}{" "}
              <span className="muted">
                ({e.actor.userId} via {viaLabel(e.actor.via)}
                {e.revision !== null ? `, revision ${e.revision}` : ""})
              </span>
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
