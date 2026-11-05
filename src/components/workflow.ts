// Pure presentation rules for the document workflow (frontend phase, D-020).
// No I/O. The backend's batch status and error codes are the only inputs; the UI
// never infers a state the server has not reported (DESIGN.md §D.8).

import type { AuditEvent, BatchStatus } from "@/domain/types";

/** Ends a message with "Nothing was changed." exactly once, whether or not the server's text already says it (D-069). */
export function nothingChanged(message: string): string {
  return /Nothing was changed/.test(message) ? message : `${message} Nothing was changed.`;
}

/** What the employee should do next for a document in each state. */
export const NEXT_STEP: Record<BatchStatus, string> = {
  uploaded: "Not read yet", // an upload does not start reading

  extracting: "Being read — wait",
  extraction_failed: "Retry, or enter manually",
  in_review: "Review and approve",
  populated: "Drafts ready",
  cancelled: "No action",
};

/** Statuses that need the employee's attention (shown first in the filter). */
export const NEEDS_ATTENTION: ReadonlySet<string> = new Set(["extraction_failed", "in_review"]);

export type StepState = "done" | "current" | "failed" | "todo" | "skipped";
export interface Step {
  key: "upload" | "read" | "review" | "drafts";
  label: string;
  state: StepState;
}

/**
 * The four visible steps of one document: upload → read → review → drafts.
 * Derived only from the server's batch status; `manual` marks a review that
 * started from manual entry instead of a reading of the document.
 */
export function lifecycleSteps(status: BatchStatus, opts: { manual?: boolean } = {}): Step[] {
  const s = (key: Step["key"], label: string, state: StepState): Step => ({ key, label, state });
  switch (status) {
    case "uploaded":
      // Uploading does not start reading: nothing is in progress until reading is started.
      return [s("upload", "Uploaded", "done"), s("read", "Not read yet", "todo"), s("review", "Review", "todo"), s("drafts", "Draft orders", "todo")];
    case "extracting":
      return [s("upload", "Uploaded", "done"), s("read", "Reading document…", "current"), s("review", "Review", "todo"), s("drafts", "Draft orders", "todo")];
    case "extraction_failed":
      return [s("upload", "Uploaded", "done"), s("read", "Reading failed", "failed"), s("review", "Review", "todo"), s("drafts", "Draft orders", "todo")];
    case "in_review":
      return [s("upload", "Uploaded", "done"), opts.manual ? s("read", "Manual entry", "skipped") : s("read", "Read document", "done"), s("review", "Review", "current"), s("drafts", "Draft orders", "todo")];
    case "populated":
      return [s("upload", "Uploaded", "done"), opts.manual ? s("read", "Manual entry", "skipped") : s("read", "Read document", "done"), s("review", "Reviewed", "done"), s("drafts", "Draft orders created", "done")];
    case "cancelled":
      return [s("upload", "Uploaded", "done"), s("read", "Cancelled", "failed"), s("review", "Review", "todo"), s("drafts", "Draft orders", "todo")];
  }
}

/**
 * Recovery guidance for each backend error code (D-024 envelope). Shown under the
 * server's own message, which stays the primary text. Unknown codes get no hint.
 */
const RECOVERY: Record<string, string> = {
  NETWORK: "The server did not answer, so this may or may not have been saved. Check the connection, then try again — a retry is not applied twice.",
  STALE_REVISION: "Someone or something changed this document. The latest values are now shown — check them and try again.",
  CONFLICT: "The latest values are now shown — check them and try again.",
  STALE_PROPOSAL: "It was not applied. Type the command again to see a fresh preview.",
  PROPOSAL_CLOSED: "This proposed change was already decided or expired. Nothing more was changed.",
  CLARIFICATION_CLOSED: "Nothing was changed. Type the instruction again.",
  STALE_CLARIFICATION: "Nothing was changed. The latest values are now shown — type the instruction again.",
  BLOCKING_ISSUES: "Resolve every item under “Needs your input”, then approve again.",
  INVALID_STATE: "This action is not possible in the document's current state. The latest state is now shown.",
  ALREADY_POPULATED: "Draft orders already exist for this document; nothing was created twice.",
  VALIDATION_FAILED: "Nothing was changed. Correct the value and try again.",
  INVALID_EDIT: "Nothing was changed. Correct the value and try again.",
  REVERT_NOT_POSSIBLE: "Nothing was changed. Correct the value directly in the review table instead.",
  RATE_LIMITED: "Nothing was changed. Wait, then try again.",
  SERVICE_UNAVAILABLE: "Nothing was sent or charged. Try again in a few minutes.",
  DOCUMENT_NOT_ACCEPTED: "Nothing was sent or charged. Try a shorter document or a clearer photo.",
  INTERPRETER_FAILED: "Nothing was changed. Edit the value directly in the review table instead.",
  FEATURE_DISABLED: "This feature is turned off on this installation. Use the review table instead.",
  NOT_FOUND: "It may have been removed, or belongs to another organisation.",
  FORBIDDEN: "Nothing was changed. Ask the person who proposed it, or propose the change yourself.",
  UNAUTHENTICATED: "Sign in to continue: use the Sign in button on this page.",
  INTERNAL: "Nothing was confirmed. Reload the page to see the saved state, then try again.",
};

export function recoveryHint(code: string | undefined): string | null {
  return (code && RECOVERY[code]) || null;
}

/** Codes after which the page must reload, because what it shows may be out of date. */
export const RELOAD_CODES: ReadonlySet<string> = new Set(["STALE_REVISION", "CONFLICT", "STALE_PROPOSAL", "PROPOSAL_CLOSED", "STALE_CLARIFICATION", "INVALID_STATE", "ALREADY_POPULATED"]);

/**
 * Whether the backend can revert this audit event: only a field correction that
 * recorded before/after snapshots (the server re-checks and may still refuse).
 */
export function isRevertible(e: AuditEvent): boolean {
  const before = e.before as { status?: unknown; row?: unknown } | null;
  if (e.entity.type !== "batch" || typeof before !== "object" || before === null) return false;
  // A deleted line that kept its contents (D-077) can be put back.
  if (e.action === "delete_row") return Boolean(before.row);
  return Boolean(e.target?.field) && "status" in before;
}

const VIA_LABEL: Record<string, string> = { manual: "app", voice: "voice command", text_command: "typed command", system: "system" };
export const viaLabel = (via: string) => VIA_LABEL[via] ?? via;
