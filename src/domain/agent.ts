/**
 * Deterministic voice agent — task model and state machine (D-034, Phase 1).
 * Pure: no I/O. The orchestrator (src/server/agent) moves a task through these
 * states, calling only allowlisted tools; every change of order data still goes
 * through the shared action layer and the employee's confirmation.
 */

export const AGENT_STATES = [
  "interpreting",
  "gathering",
  "planning",
  "awaiting_plan_confirmation",
  "executing",
  "awaiting_clarification",
  "awaiting_change_confirmation",
  "awaiting_approval",
  "approving",
  "completed",
  "partially_completed",
  "failed",
  "cancelled",
] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<AgentState> = new Set(["completed", "partially_completed", "failed", "cancelled"]);
/** States in which the task waits for the employee. */
export const WAITING_STATES: ReadonlySet<AgentState> = new Set(["awaiting_plan_confirmation", "awaiting_clarification", "awaiting_change_confirmation", "awaiting_approval"]);
/** States in which the server is working; a task left here by a crash can be retried after the lease expires. */
export const WORKING_STATES: ReadonlySet<AgentState> = new Set(["interpreting", "gathering", "planning", "executing", "approving"]);

/** The only allowed transitions. Anything else is a bug or a stale request and is refused. */
const TRANSITIONS: Record<AgentState, readonly AgentState[]> = {
  interpreting: ["gathering", "failed", "cancelled"],
  gathering: ["planning", "awaiting_clarification", "completed", "failed", "cancelled"],
  planning: ["awaiting_plan_confirmation", "completed", "failed", "cancelled"],
  awaiting_plan_confirmation: ["executing", "cancelled"],
  executing: ["awaiting_clarification", "awaiting_change_confirmation", "awaiting_approval", "completed", "partially_completed", "failed", "cancelled"],
  awaiting_clarification: ["gathering", "planning", "executing", "awaiting_change_confirmation", "completed", "cancelled"],
  awaiting_change_confirmation: ["executing", "awaiting_clarification", "cancelled"],
  // → executing: recover one document (retry reading / manual entry) or apply a typed correction (Phase 2).
  awaiting_approval: ["approving", "partially_completed", "completed", "cancelled", "executing", "awaiting_change_confirmation"],
  // Cancel requested during approval: documents already approved stay approved; the rest are not started.
  approving: ["completed", "partially_completed", "failed", "cancelled"],
  completed: [],
  partially_completed: ["gathering", "executing"], // retry the task, or recover one document
  failed: ["gathering", "executing"], // retry the task, or recover one document
  cancelled: [],
};

/**
 * Whether a task occupies its owner's single active-task slot (P1): not finished, and not a
 * working task whose lease expired (an interrupted task may be replaced or retried).
 */
export function isActiveTask(task: Pick<AgentTask, "state" | "lease">, now: Date): boolean {
  if (TERMINAL_STATES.has(task.state)) return false;
  if (WORKING_STATES.has(task.state) && (!task.lease || Date.parse(task.lease.until) < now.getTime())) return false;
  return true;
}

export function canTransition(from: AgentState, to: AgentState): boolean {
  return TRANSITIONS[from].includes(to);
}

export class AgentStateError extends Error {
  constructor(
    public from: AgentState,
    public to: AgentState,
  ) {
    super(`A task that is "${from.replace(/_/g, " ")}" cannot move to "${to.replace(/_/g, " ")}".`);
  }
}

/** Per-document progress inside a task. */
export type AgentDocumentStatus =
  | "pending" // gathered, not yet worked on
  | "reading" // being read (by this task, or by another operation the task is waiting for)
  | "skipped" // nothing to do (already has drafts, cancelled, or excluded)
  | "needs_manual_entry" // could not be read automatically
  | "extraction_failed"
  | "needs_review" // blocking issues the agent could not resolve
  | "ready" // no blocking issues; can be approved
  | "approved" // drafts created (backend confirmed)
  | "approval_failed";

export interface AgentDocument {
  batchId: string;
  name: string;
  uploadedAt: string;
  /** Document status when the agent last read it (from the existing batch state machine). */
  batchStatus: string;
  status: AgentDocumentStatus;
  /** Needs reading (extraction) before it can be checked: uploaded, failed, or stuck. */
  needsReading: boolean;
  /** Review revision the agent last saw; approval uses exactly this revision (stale → refused). */
  revision: number | null;
  /** Each retailer becomes its own draft order — never merged. */
  /** Review data as read from the slip (never invented): one entry per retailer, plus unassigned lines. */
  retailers: {
    name: string;
    groupId?: string | null;
    delivery?: string | null;
    lines: { product: string; quantity: string; unit: string; rate?: string | null; scheme?: string | null; rowId?: string }[];
  }[];
  blocking: string[];
  warnings: string[];
  message: string | null;
  orderIds: string[];
  /** What this task actually did to the document, backend-confirmed (used in every report, incl. cancellation). */
  done: string[];
  /**
   * D-143: the document job this task follows for this document (document jobs on). The agent never runs the job; the
   * backend orchestrator does. The id lets the conversation follow the job's own status and progress events.
   */
  jobId?: string | null;
}

export interface AgentQuestion {
  id: string;
  /** scope: include earlier documents; field: a missing/unclear value; assign: which retailer a line belongs to;
   *  unit: an unrecognised unit (warning); duplicate: a line that appears twice (warning). */
  kind: "scope" | "field" | "assign" | "unit" | "duplicate" | "placement";
  text: string;
  /** For field questions: what is being asked for, on which record. */
  batchId?: string;
  target?: { kind: "row" | "group"; id: string; field: "quantity" | "unit" | "productName" | "retailerName" };
  expects: "yes_no" | "number" | "unit" | "text" | "retailer" | "unit_or_keep" | "remove_or_keep" | "choice";
  /**
   * D-143, "placement": is a retailer section on the slip one already on record, or a new one? The options come from the
   * backend's own placement question (`nextQuestion`); the answer is submitted to the backend, which validates it.
   */
  placement?: { options: { label: string; choice: { kind: "known"; name: string } | { kind: "document"; groupId: string } | { kind: "new"; name?: string } }[] };
  /** For "assign": the retailers on this document the answer must match. */
  choices?: string[];
  attempts: number;
  error: string | null;
}

/** One document offered in the plan, with what the agent would do to it (Phase 2 selection). */
export interface PlanDocument {
  batchId: string;
  name: string;
  uploadedAt: string;
  batchStatus: string;
  /** read = needs reading; wait = already being read by another operation; check = already read; skip = nothing to do. */
  action: "read" | "wait" | "check" | "skip";
  note: string;
}

export type AgentPending =
  | { kind: "plan"; steps: string[]; needsExtraction: string[]; paidExtraction: boolean; extractionEnabled: boolean; documents: PlanDocument[] }
  | { kind: "question"; question: AgentQuestion }
  | {
      kind: "change";
      batchId: string;
      proposalId: string;
      /** The field issue this change answers ("batchId:targetId:field"), skipped if the change is declined. */
      issueKey: string;
      question: string;
      reasons: string[];
      valueCheck: { field: string; value: string; before: string | null; mustRetype?: boolean; alternatives?: string[] } | null;
      error: string | null;
    }
  | { kind: "approval"; documents: { batchId: string; name: string; revision: number; retailers: string[] }[] };

export interface AgentLogEntry {
  at: string;
  kind: "transition" | "tool" | "note";
  /** transition: "from → to"; tool: tool name; note: free text for the employee. */
  label: string;
  ok: boolean;
  detail: string | null;
}

export interface AgentTask {
  id: string;
  orgId: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Incremented on every save; requests carry the revision they saw (stale → refused). */
  revision: number;
  kind: "process_documents";
  state: AgentState;
  input: { text: string; transcriptionId: string | null; via: "voice" | "text_command" };
  scope: { day: string; timezone: string; includeEarlier: boolean };
  documents: AgentDocument[];
  pending: AgentPending | null;
  /** Ids the tools have returned in this task; tool arguments may only use these (no invented ids). */
  knownIds: { batches: string[]; rows: string[]; groups: string[]; proposals: string[] };
  /** Field issues the employee chose to skip (left for manual review), as "batchId:targetId:field". */
  skipped: string[];
  /** Client request ids already handled, so a retried request does not act twice. */
  handledRequests: string[];
  /** While the server works on the task: who holds it and until when (crash recovery). */
  lease: { until: string } | null;
  /**
   * Cancellation asked for while the server was working (P2). The worker finishes the operation
   * already in progress, starts nothing new, and closes the task with what was actually done.
   */
  cancelRequested?: { at: string; by: string } | null;
  /** The agent's reply to the last typed correction when it did not lead to a change (e.g. "which retailer?"). */
  notice?: string | null;
  /**
   * D-143/D-144: the task is following document jobs that are still running (state stays "executing"). No request holds
   * it, so it is not "interrupted"; the SCHEDULER advances it (the job tick, `AgentService.advanceFollowing`), never the
   * browser. `until` is held by the tick advancing it right now (two ticks never advance it at once); `scope` is the
   * environment whose scheduler advances it (D-118).
   */
  following?: { since: string; until: string | null; scope?: string } | null;
  log: AgentLogEntry[];
  /** Final report, set only from backend-confirmed results. */
  outcome: { summary: string; approved: string[]; manualReview: string[]; failed: string[]; documents?: AgentReportRow[] } | null;
}

/** One line of the final report per document (Phase 2, step 8), built only from backend-confirmed state. */
export interface AgentReportRow {
  batchId: string;
  name: string;
  /** Where the source document and its review can be opened. */
  link: string;
  result: "approved" | "needs_attention" | "failed" | "not_selected" | "skipped";
  read: boolean;
  corrections: number;
  orderIds: string[];
  reason: string | null;
}

/** Builds the per-document report rows from the task's documents. */
export function reportRows(docs: AgentDocument[]): AgentReportRow[] {
  return docs.map((d) => {
    const result: AgentReportRow["result"] =
      d.status === "approved"
        ? "approved"
        : d.status === "extraction_failed" || d.status === "approval_failed"
          ? "failed"
          : d.status === "skipped"
            ? d.message === "Not selected for this task." ? "not_selected" : "skipped"
            : "needs_attention";
    const reason =
      result === "approved"
        ? null
        : d.status === "ready"
          ? "Ready but not approved."
          : d.status === "reading"
            ? "Reading was in progress; see the document page for its current state."
            : (d.message ?? (d.blocking.length ? d.blocking.join(" ") : d.status.replace(/_/g, " ")));
    return {
      batchId: d.batchId,
      name: d.name,
      link: `/retailers/documents/${d.batchId}`, // the document's retailer-wise tables in Retailers (D-073)
      result,
      // Only a successful read counts ("reading attempted, failed: …" does not).
      read: d.done.some((x) => /^read \(/.test(x)),
      corrections: d.done.filter((x) => x.startsWith("changed:")).length,
      orderIds: d.orderIds,
      reason,
    };
  });
}

/** Moves a task to `to`, or throws AgentStateError. Adds a transition log entry. */
export function transition(task: AgentTask, to: AgentState, at: string, detail: string | null = null): AgentTask {
  if (!canTransition(task.state, to)) throw new AgentStateError(task.state, to);
  return { ...task, state: to, updatedAt: at, log: [...task.log, { at, kind: "transition", label: `${task.state} → ${to}`, ok: true, detail }] };
}

/** Calendar day (YYYY-MM-DD) of an instant in a time zone. */
export function dayIn(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

/** Plain-language state names for the UI. */
export const STATE_LABEL: Record<AgentState, string> = {
  interpreting: "Understanding the request",
  gathering: "Finding documents",
  planning: "Preparing a plan",
  awaiting_plan_confirmation: "Waiting for you to confirm the plan",
  executing: "Working",
  awaiting_clarification: "Waiting for your answer",
  awaiting_change_confirmation: "Waiting for you to confirm a change",
  awaiting_approval: "Waiting for your approval",
  approving: "Creating draft orders",
  completed: "Completed",
  partially_completed: "Partly completed — some items need attention",
  failed: "Failed",
  cancelled: "Cancelled",
};
