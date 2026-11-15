import { isExtractionStale } from "@/domain/batch";
import {
  AgentStateError,
  dayIn,
  STATE_LABEL,
  TERMINAL_STATES,
  transition,
  WAITING_STATES,
  WORKING_STATES,
  type AgentDocument,
  type AgentQuestion,
  type PlanDocument,
  reportRows,
  type AgentState,
  type AgentTask,
} from "@/domain/agent";
import { resolveRetailer } from "@/domain/actions";
import { nextQuestion } from "@/domain/integration";
import type { ProgressEvent } from "@/domain/progress-events";
import type { Actor, AuditEvent, Batch, Issue, IssueCode } from "@/domain/types";
import type { BatchRepository } from "../ports";
import { PROGRESS_WINDOW_MS, ServiceError, type ActionOutcome, type BatchService, type BatchView, type ProposalDecision } from "../service";
import { readNumber } from "../voice/offline";
import type { CommandInterpreter } from "../voice/ports";
import { callTool, ToolRejectedError, type ActorApi } from "./tools";

/**
 * Deterministic agent orchestration (D-034, Phase 1). One task type: "process today's
 * documents and prepare draft orders per retailer". The steps are fixed code — no model
 * plans or chooses tools. The interpreter (rules by default) only recognises the request.
 *
 * Flow: interpreting → gathering → planning → awaiting_plan_confirmation → executing
 *   (read documents that need it · check each document · ask about each blocking field ·
 *    every answer becomes a proposal the employee confirms) → awaiting_approval →
 *   approving (existing approval, one draft per retailer) → completed / partially_completed / failed.
 * Every request carries the task revision it saw; a stale request is refused. A retried
 * request (same requestId) returns the task unchanged. Progress is saved after every step,
 * so a crash leaves a task that can be retried.
 */

export const AGENT_TIMEZONE = "Asia/Kolkata";
export const DEFAULT_TIMINGS: AgentTimings = { leaseMs: 2 * 60 * 1000, heartbeatMs: 30 * 1000, readTimeoutMs: 3 * 60 * 1000, waitForReadingMs: 2 * 60 * 1000, pollMs: 2000 };
const TIMED_OUT = Symbol("timed out");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_ANSWER_ATTEMPTS = 3;
const MAX_LOG = 300;

/** Blocking issues the agent can ask about, and what kind of answer each needs. */
const ANSWERABLE: Partial<Record<IssueCode, { field: "quantity" | "unit" | "productName" | "retailerName"; expects: AgentQuestion["expects"] }>> = {
  QUANTITY_MISSING: { field: "quantity", expects: "number" },
  QUANTITY_UNCLEAR: { field: "quantity", expects: "number" },
  QUANTITY_NOT_POSITIVE: { field: "quantity", expects: "number" },
  QUANTITY_TOO_LARGE: { field: "quantity", expects: "number" },
  UNIT_MISSING: { field: "unit", expects: "unit" },
  UNIT_UNCLEAR: { field: "unit", expects: "unit" },
  PRODUCT_NAME_MISSING: { field: "productName", expects: "text" },
  PRODUCT_NAME_UNCLEAR: { field: "productName", expects: "text" },
  RETAILER_NAME_MISSING: { field: "retailerName", expects: "text" },
  RETAILER_NAME_UNCLEAR: { field: "retailerName", expects: "text" },
};
const FIELD_WORD = { quantity: "quantity", unit: "unit", productName: "product name", retailerName: "retailer name" } as const;
const OPEN_BATCH_STATUSES = new Set(["uploaded", "extracting", "extraction_failed", "in_review"]);

export interface AgentDeps {
  batches: BatchService;
  repo: BatchRepository;
  interpreter: CommandInterpreter;
  now?: () => Date;
  newId?: () => string;
  timezone?: string;
  /**
   * Run long steps (reading documents) in the background after the request has claimed the task
   * (Phase 2). Default false (the request does the work, as in Phase 1); the app container sets true.
   */
  background?: boolean;
  timings?: Partial<AgentTimings>;
}

export interface AgentTimings {
  /** How long a working task holds the task without saving before it counts as interrupted. */
  leaseMs: number;
  /** Background work renews the lease this often, also while one long read is running. */
  heartbeatMs: number;
  /** A single read that takes longer is reported as timed out (it may still finish later). */
  readTimeoutMs: number;
  /** How long to wait for a reading that another operation already started. */
  waitForReadingMs: number;
  /** How often to look while waiting for that reading. */
  pollMs: number;
}

/** What the API returns: the task without internal bookkeeping, plus display helpers. */
/**
 * D-143: `progress` — for each document the task is still working on, its document job (if any) and the progress events
 * the backend recorded (D-124: built from stored job and reading state only, never guessed). The conversation narrates
 * these; it never invents a stage.
 */
export type AgentTaskView = Omit<AgentTask, "knownIds" | "handledRequests" | "lease"> & { label: string; interrupted: boolean; progress?: { batchId: string; name: string; jobId: string | null; events: ProgressEvent[] }[] };

/** D-143: how long one request may spend starting and following readings before it hands the rest to the next check. */
export const FOLLOW_BUDGET_MS = 240_000;

type RequestMeta = { revision?: number; requestId?: string };

/** Holds one request's work on a task: transitions, tool calls, checkpoints. */
class Run {
  events: AuditEvent[] = [];
  views = new Map<string, BatchView>();
  /** Set when the work continues in the background; the request then returns without saving again. */
  detached = false;
  private lock: Promise<unknown> = Promise.resolve();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  /** True once this request has done anything (a tool call or a transition). */
  acted = false;
  /** D-143: readings this request started as jobs; run together (each bounded by the job runner's own budget). */
  finishers: (() => Promise<unknown>)[] = [];

  constructor(
    private svc: AgentService,
    public task: AgentTask,
    public api: ActorApi,
    private actor: Actor,
  ) {}

  private at() {
    return this.svc.now().toISOString();
  }

  move(to: AgentState, detail: string | null = null) {
    const from = this.task.state;
    this.acted = true;
    try {
      this.task = transition(this.task, to, this.at(), detail);
    } catch (e) {
      if (e instanceof AgentStateError) throw new ServiceError("INVALID_TRANSITION", e.message, { from, to });
      throw e;
    }
    this.task.lease = WORKING_STATES.has(to) ? { until: new Date(this.svc.now().getTime() + this.svc.timings.leaseMs).toISOString() } : null;
    this.events.push(this.svc.event(this.task, this.actor, "agent_state_changed", `Agent task: ${from} → ${to}${detail ? ` (${detail})` : ""}`, this.task.id, { from, to, detail }));
  }

  note(label: string, ok = true, detail: string | null = null) {
    this.task = { ...this.task, log: [...this.task.log, { at: this.at(), kind: "note" as const, label, ok, detail }].slice(-MAX_LOG) };
  }

  /** Runs one allowlisted tool and records the outcome in the task log and the audit trail. */
  /** Read-only lookup used for polling: not logged or audited each time (the outcome is). */
  async quietRead(batchId: string) {
    return callTool(this.api, this.task, "read_document", { batchId });
  }

  /**
   * While background work runs, renew the lease regularly — also during one long read — so a
   * live run is never mistaken for an interrupted one. A failed renewal is ignored: the next
   * checkpoint detects the conflict (e.g. a cancellation) and handles it.
   */
  startHeartbeat(ms: number) {
    this.heartbeat = setInterval(() => {
      void this.withLock(async () => {
        if (!WORKING_STATES.has(this.task.state) || this.task.following) return;
        const prev = this.task.revision;
        const next: AgentTask = { ...this.task, lease: { until: new Date(this.svc.now().getTime() + this.svc.timings.leaseMs).toISOString() }, revision: prev + 1 };
        const saved = await this.svc.repo.saveAgentTask(next, prev, [], this.svc.now());
        if (saved.ok) this.task = { ...this.task, lease: next.lease, revision: next.revision };
      }).catch(() => undefined);
    }, ms);
  }

  stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** Saves (checkpoints and heartbeats) never overlap within one run. */
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  async tool(name: string, args: Record<string, unknown>) {
    let result;
    this.acted = true;
    try {
      result = await callTool(this.api, this.task, name, args);
    } catch (e) {
      if (e instanceof ToolRejectedError) {
        await this.svc.audit([this.svc.event(this.task, this.actor, "agent_tool_rejected", `Agent tool refused: ${e.message}`, this.task.id, { tool: name, ...e.details })]);
      }
      throw e;
    }
    const batchId = typeof args.batchId === "string" ? args.batchId : this.task.id;
    const detail = result.ok ? null : `${result.code}: ${result.message}`;
    this.task = { ...this.task, log: [...this.task.log, { at: this.at(), kind: "tool" as const, label: name, ok: result.ok, detail: batchId === this.task.id ? detail : `${this.docName(batchId)}${detail ? ` — ${detail}` : ""}` }].slice(-MAX_LOG) };
    // Tool outcomes are audited immediately (they already happened, whatever happens to the task afterwards).
    await this.svc.audit([
      this.svc.event(this.task, this.actor, "agent_tool_called", `Agent ${name} ${result.ok ? "succeeded" : `failed: ${result.message}`}`, batchId, {
        tool: name,
        ok: result.ok,
        ...(result.ok ? {} : { code: result.code }),
      }, typeof args.requestId === "string" ? args.requestId : null),
    ]);
    return result;
  }

  docName(batchId: string) {
    return this.task.documents.find((d) => d.batchId === batchId)?.name ?? "document";
  }

  updateDoc(batchId: string, patch: Partial<AgentDocument>) {
    this.task = { ...this.task, documents: this.task.documents.map((d) => (d.batchId === batchId ? { ...d, ...patch } : d)) };
  }

  /** Records work this task completed on a document (shown in every report, including cancellation). */
  done(batchId: string, what: string) {
    this.task = { ...this.task, documents: this.task.documents.map((d) => (d.batchId === batchId ? { ...d, done: [...d.done, what] } : d)) };
  }

  remember(kind: keyof AgentTask["knownIds"], ids: string[]) {
    const merged = [...new Set([...this.task.knownIds[kind], ...ids])];
    this.task = { ...this.task, knownIds: { ...this.task.knownIds, [kind]: merged } };
  }

  /** Saves progress (optimistic concurrency): refused if the task changed meanwhile, e.g. it was cancelled. */
  save(requestId?: string) {
    return this.withLock(() => this.saveNow(requestId));
  }

  private async saveNow(requestId?: string): Promise<void> {
    const prev = this.task.revision;
    const handled = requestId && !this.task.handledRequests.includes(requestId) ? [...this.task.handledRequests, requestId].slice(-50) : this.task.handledRequests;
    // A working task renews its lease at every checkpoint, so a long run that keeps saving is never
    // mistaken for an interrupted one (and taken over by a retry, a cancel or a new start).
    // D-143: a task following document jobs is held by no request (lease null); `following.until` guards an advance.
    const lease = this.task.following ? null : WORKING_STATES.has(this.task.state) ? { until: new Date(this.svc.now().getTime() + this.svc.timings.leaseMs).toISOString() } : this.task.lease;
    const next: AgentTask = { ...this.task, lease, revision: prev + 1, updatedAt: this.at(), handledRequests: handled };
    const saved = await this.svc.repo.saveAgentTask(next, prev, this.events, this.svc.now());
    if (!saved.ok && saved.reason === "active") {
      // Re-activating this task (e.g. a retry) while the owner has another active task: refused, nothing written.
      throw new ServiceError("TASK_ACTIVE", "You already have another task in progress. Finish or cancel it first.", { taskId: saved.activeTaskId });
    }
    if (!saved.ok) {
      const stored = await this.svc.repo.getAgentTask(this.task.id);
      // P2: cancellation was requested while this request was working. Keep everything this request
      // actually did (it already happened), stop here, and close the task with an accurate report.
      if (stored?.cancelRequested && !TERMINAL_STATES.has(stored.state) && this.mayFinishCancel && !this.finalizingCancel) {
        this.finalizingCancel = true;
        this.task = {
          ...this.task,
          revision: stored.revision,
          cancelRequested: stored.cancelRequested,
          handledRequests: [...new Set([...stored.handledRequests, ...handled])],
          // Keep the cancel request in the activity log (this request's copy did not have it).
          log: [...this.task.log, { at: stored.cancelRequested.at, kind: "note" as const, label: `Cancellation requested by ${stored.cancelRequested.by}: the step in progress finished, then the task stopped.`, ok: true, detail: null }].slice(-MAX_LOG),
        };
        await this.svc.finishCancel(this, "cancel requested while working");
        await this.saveNow();
        throw new TaskCancelled();
      }
      throw new ServiceError("CONFLICT", "The task was changed by another request (for example it was cancelled). Reload it to see its current state.");
    }
    this.task = next;
    this.events = [];
  }

  finalizingCancel = false;
  /** Only the request doing the work may close a requested cancellation (never a second cancel request). */
  mayFinishCancel = true;
}

export class AgentService {
  readonly repo: BatchRepository;
  readonly now: () => Date;
  private newId: () => string;
  private timezone: string;
  readonly timings: AgentTimings;
  private running = new Set<Promise<unknown>>();

  constructor(private deps: AgentDeps) {
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.timezone = deps.timezone ?? AGENT_TIMEZONE;
  }

  forActor(actor: Actor) {
    return {
      start: (input: { text?: string; transcriptionId?: string; requestId?: string }) => this.start(actor, input),
      get: (taskId: string) => this.get(actor, taskId),
      list: () => this.list(actor),
      confirmPlan: (taskId: string, input: RequestMeta & { allowPaidExtraction?: boolean; batchIds?: string[] }) => this.confirmPlan(actor, taskId, input),
      answer: (taskId: string, input: RequestMeta & { questionId: string; answer: string }) => this.answer(actor, taskId, input),
      decideChange: (taskId: string, input: RequestMeta & { decision: "confirm" | "decline"; confirmedValue?: string }) => this.decideChange(actor, taskId, input),
      approve: (taskId: string, input: RequestMeta & { documents: { batchId: string; revision: number }[] }) => this.approve(actor, taskId, input),
      cancel: (taskId: string, input: RequestMeta = {}) => this.cancel(actor, taskId, input),
      correct: (taskId: string, input: RequestMeta & { batchId: string; text: string }) => this.correct(actor, taskId, input),
      recoverDocument: (taskId: string, input: RequestMeta & { batchId: string; action: "read" | "manual"; allowPaidExtraction?: boolean }) => this.recoverDocument(actor, taskId, input),
      retry: (taskId: string, input: RequestMeta) => this.retry(actor, taskId, input),
    };
  }

  // ---------------------------------------------------------------------------
  // Audit helpers (same shape as BatchService events)

  event(task: AgentTask, actor: Actor, action: string, summary: string, batchId: string, after: unknown, requestId: string | null = null): AuditEvent {
    return {
      id: this.newId(),
      orgId: task.orgId,
      at: this.now().toISOString(),
      actor: { userId: actor.userId, via: task.input.via },
      action,
      entity: { type: "agent_task", id: task.id },
      batchId,
      target: null,
      before: null,
      after,
      summary,
      revision: null,
      requestId,
      proposalId: null,
    };
  }

  audit(events: AuditEvent[]) {
    return this.repo.appendAuditEvents(events);
  }

  toView(task: AgentTask): AgentTaskView {
    const { knownIds: _k, handledRequests: _h, lease, ...rest } = task;
    const interrupted = WORKING_STATES.has(task.state) && !task.following && (!lease || Date.parse(lease.until) < this.now().getTime());
    const label = task.following && !task.cancelRequested
      ? "Reading documents — following their processing"
      : interrupted
      ? task.cancelRequested
        ? "Interrupted while cancelling — cancel again to close it"
        : "Interrupted — retry to continue"
      : task.cancelRequested && !TERMINAL_STATES.has(task.state)
        ? "Cancelling — the current step finishes, then the task stops"
        : STATE_LABEL[task.state];
    return { ...rest, label, interrupted };
  }

  // ---------------------------------------------------------------------------
  // Public operations

  async start(actor: Actor, input: { text?: string; transcriptionId?: string; requestId?: string }): Promise<AgentTaskView> {
    if (Boolean(input.text?.trim()) === Boolean(input.transcriptionId)) {
      throw new ServiceError("VALIDATION_FAILED", "Send exactly one of text or transcriptionId.", { fieldErrors: { text: "Required" } });
    }
    if (input.requestId) {
      const existing = await this.repo.findAgentTaskByRequestId(actor.orgId, actor.userId, input.requestId);
      if (existing) return this.toView(existing); // retried start: same task, nothing done twice
    }
    // The one-active-task rule is enforced by the atomic insert below, not by a check here (P1).

    let text = input.text?.trim() ?? "";
    let via: "voice" | "text_command" = "text_command";
    let transcriptionId: string | null = null;
    if (input.transcriptionId) {
      const t = await this.repo.getTranscription(input.transcriptionId);
      if (!t || t.orgId !== actor.orgId) throw new ServiceError("NOT_FOUND", "Transcription not found.");
      text = t.transcript;
      via = "voice";
      transcriptionId = t.id;
    }
    if (text.length > 500) throw new ServiceError("VALIDATION_FAILED", "The request is too long.", { fieldErrors: { text: "At most 500 characters" } });

    const at = this.now().toISOString();
    const task: AgentTask = {
      id: this.newId(),
      orgId: actor.orgId,
      createdBy: actor.userId,
      createdAt: at,
      updatedAt: at,
      revision: 0,
      kind: "process_documents",
      state: "interpreting",
      input: { text, transcriptionId, via },
      scope: { day: dayIn(at, this.timezone), timezone: this.timezone, includeEarlier: false },
      documents: [],
      pending: null,
      knownIds: { batches: [], rows: [], groups: [], proposals: [] },
      skipped: [],
      handledRequests: input.requestId ? [input.requestId] : [],
      lease: { until: new Date(this.now().getTime() + this.timings.leaseMs).toISOString() },
      log: [],
      outcome: null,
    };
    const started = this.event(task, actor, "agent_task_started", `Agent task started: "${text}"`, task.id, { text, via, transcriptionId });
    // Atomic: refused if this user already has an active task (or a task for this requestId);
    // a refused start writes no task and no audit event.
    const inserted = await this.repo.insertAgentTask(task, [started], input.requestId ?? null, this.now());
    if (!inserted.ok) {
      if (inserted.reason === "duplicate_request") return this.toView((await this.repo.getAgentTask(inserted.taskId))!); // concurrent retry of the same start
      throw new ServiceError("TASK_ACTIVE", "You already have a task in progress. Finish or cancel it first.", { taskId: inserted.activeTaskId });
    }

    const run = new Run(this, task, this.deps.batches.forActor(actor), actor);
    return this.guard(run, async () => {
      const interpretation = await this.deps.interpreter.interpret(text, { retailers: [], products: [] });
      if (interpretation.kind !== "task") {
        const reason =
          interpretation.kind === "unsupported"
            ? interpretation.reason
            : "That is a change to one document. Open the document and use its assistant, or say e.g. \"Process today's distributor slips and prepare draft orders for each retailer.\"";
        run.move("failed", "not a task");
        run.task = { ...run.task, outcome: { summary: `Not started: ${reason}`, approved: [], manualReview: [], failed: [] } };
        return;
      }
      run.note(`Understood: process the documents uploaded on ${run.task.scope.day} (${this.timezone}) and prepare draft orders per retailer.`);
      run.move("gathering");
      await this.gather(run);
    });
  }

  async get(actor: Actor, taskId: string): Promise<AgentTaskView> {
    const task = await this.load(actor, taskId);
    const view = this.toView(task);
    if (TERMINAL_STATES.has(task.state)) return view;
    // D-143: the backend's own progress events for the documents still being worked on (read-only).
    const api = this.deps.batches.forActor(actor);
    // Production voice test 2026-11-15: a reading that finished within seconds (the document now "ready") vanished
    // from the view before the panel's next look, so nothing it found was ever said. A document read moments ago keeps
    // its events while they are recent (PROGRESS_WINDOW_MS); the listener says each event once.
    const recent = (events: ProgressEvent[]) => events.some((e) => this.now().getTime() - Date.parse(e.at) <= PROGRESS_WINDOW_MS);
    const active = task.documents.filter((d) => d.status === "reading" || d.status === "pending" || (d.status === "ready" && d.jobId)).slice(0, 20);
    const progress = (
      await Promise.all(
        active.map(async (d) => {
          const v = await api.view(d.batchId).catch(() => null);
          return { batchId: d.batchId, name: d.name, jobId: d.jobId ?? null, events: v?.progress ?? [], ready: d.status === "ready" };
        }),
      )
    )
      .filter((p) => !p.ready || recent(p.events))
      .map(({ ready: _ready, ...p }) => p);
    return { ...view, progress };
  }

  /**
   * D-143/D-144: moves a task that follows document jobs on, from the backend's own state only. Called by the SCHEDULER
   * (`advanceFollowing`, from the job tick) — never by the browser: the frontend only observes. It runs no job step (the
   * tick's dispatch does that); it reads each document's status and takes in what finished: read documents are checked,
   * failures carry the backend's reason, and when nothing is reading any more the task goes on to its questions or
   * approval. A revision-checked save of `following.until` makes sure two ticks never advance it at once.
   */
  async advance(actor: Actor, taskId: string): Promise<void> {
    const task = await this.load(actor, taskId);
    if (task.state !== "executing" || !task.following) return;
    if (task.following.until && Date.parse(task.following.until) > this.now().getTime()) return; // another check has it
    const run = new Run(this, task, this.deps.batches.forActor(actor), actor);
    run.task = { ...run.task, following: { ...task.following, until: new Date(this.now().getTime() + this.timings.leaseMs).toISOString() } };
    try {
      await run.save();
    } catch (e) {
      if (e instanceof ServiceError && e.code === "CONFLICT") return; // another check took it first
      throw e;
    }
    await this.guard(run, async (r) => {
      if (r.task.cancelRequested) {
        r.task = { ...r.task, following: null };
        await this.finishCancel(r, null);
        return;
      }
      if (await this.collectReadings(r)) return;
      for (const doc of r.task.documents.filter((d) => d.status === "pending")) await this.reviewDocument(r, doc.batchId);
      await r.save();
      await this.next(r);
    });
  }

  /**
   * D-144: the scheduler's part for agent tasks (called by the job tick after its dispatch). Advances every task of this
   * environment that follows document jobs, oldest first, each as its OWN owner through the same organisation-scoped
   * service (so isolation is the same as for the person), until `until` or `limit`. One task's error is recorded on that
   * task (by `advance`) and never stops the others. Returns how many tasks it looked at.
   */
  async advanceFollowing(opts: { until: number; limit?: number }): Promise<number> {
    const tasks = await this.repo.listFollowingAgentTasks(this.deps.batches.jobScopeName, opts.limit ?? 20);
    let n = 0;
    for (const t of tasks) {
      if (this.now().getTime() >= opts.until) break;
      n++;
      await this.advance({ userId: t.createdBy, orgId: t.orgId }, t.id).catch((e) => console.error("agent task advance", e instanceof Error ? e.name : "unknown"));
    }
    return n;
  }

  async list(actor: Actor): Promise<AgentTaskView[]> {
    return (await this.repo.listAgentTasks(actor.orgId, actor.userId)).slice(0, 20).map((t) => this.toView(t));
  }

  async confirmPlan(actor: Actor, taskId: string, input: RequestMeta & { allowPaidExtraction?: boolean; batchIds?: string[] }) {
    return this.step(actor, taskId, input, ["awaiting_plan_confirmation"], async (run) => {
      const plan = run.task.pending;
      if (plan?.kind !== "plan") throw new ServiceError("INVALID_STATE", "There is no plan to confirm.");
      // Selection (Phase 2): only documents offered in this plan, each at most once; the rest are not touched.
      const offered = new Map(plan.documents.filter((d) => d.action !== "skip").map((d) => [d.batchId, d]));
      const chosen = input.batchIds ?? [...offered.keys()];
      if (chosen.length === 0) throw new ServiceError("VALIDATION_FAILED", "Select at least one document.", { fieldErrors: { batchIds: "Required" } });
      if (new Set(chosen).size !== chosen.length) throw new ServiceError("VALIDATION_FAILED", "A document was selected twice.", { fieldErrors: { batchIds: "Duplicate" } });
      const notOffered = chosen.filter((id) => !offered.has(id));
      if (notOffered.length) {
        throw new ServiceError("VALIDATION_FAILED", "Only documents offered in this plan can be selected (unknown, inaccessible or already finished documents are refused).", { fieldErrors: { batchIds: "Not in this plan" } });
      }
      const selected = new Set(chosen);
      for (const d of run.task.documents) {
        if (d.status === "pending" && !selected.has(d.batchId)) run.updateDoc(d.batchId, { status: "skipped", needsReading: false, message: "Not selected for this task." });
      }
      if (offered.size !== selected.size) run.note(`Selected ${selected.size} of ${offered.size} document(s).`);
      const allowPaid = input.allowPaidExtraction === true;
      run.note(plan.paidExtraction ? (allowPaid ? "You allowed paid reading of documents." : "Paid reading was not allowed; those documents will be listed for manual entry.") : "Plan confirmed.");
      run.task = { ...run.task, pending: null };
      await this.begin(run, "executing", input.requestId);
      await this.fork(run, (r) => this.execute(r, allowPaid));
    });
  }

  async answer(actor: Actor, taskId: string, input: RequestMeta & { questionId: string; answer: string }) {
    return this.step(actor, taskId, input, ["awaiting_clarification"], async (run) => {
      const pending = run.task.pending;
      if (pending?.kind !== "question" || pending.question.id !== input.questionId) {
        throw new ServiceError("STALE_REVISION", "That question is no longer open. Reload the task.");
      }
      const q = pending.question;
      const answer = input.answer.trim();
      if (q.kind === "scope") return this.answerScope(run, q, answer, input.requestId);
      return this.answerField(run, q, answer, input.requestId);
    });
  }

  async decideChange(actor: Actor, taskId: string, input: RequestMeta & { decision: "confirm" | "decline"; confirmedValue?: string }) {
    return this.step(actor, taskId, input, ["awaiting_change_confirmation"], async (run) => {
      const change = run.task.pending;
      if (change?.kind !== "change") throw new ServiceError("INVALID_STATE", "There is no change waiting for confirmation.");
      run.task = { ...run.task, pending: null };
      await this.begin(run, "executing", input.requestId);
      if (input.decision === "decline") {
        await run.tool("reject_change", { batchId: change.batchId, proposalId: change.proposalId });
        run.note(`Declined: ${change.question} — left for manual review.`);
        if (change.issueKey) run.task = { ...run.task, skipped: [...run.task.skipped, change.issueKey] };
      } else {
        const r = await run.tool("confirm_change", { batchId: change.batchId, proposalId: change.proposalId, ...(input.confirmedValue ? { confirmedValue: input.confirmedValue } : {}) });
        if (!r.ok && r.code === "CONFIRMATION_REQUIRED") {
          run.task = { ...run.task, pending: { ...change, error: r.message } }; // back to waiting; nothing changed
          run.move("awaiting_change_confirmation", "number not confirmed");
          return;
        }
        if (r.ok) {
          run.note(`Changed (confirmed by the server): ${(r.value as ProposalDecision).proposal.preview.summary}`);
          run.done(change.batchId, `changed: ${(r.value as ProposalDecision).proposal.preview.summary}`);
        }
        else run.note(`Not changed: ${r.message}`, false);
      }
      run.views.delete(change.batchId);
      await this.reviewDocument(run, change.batchId);
      await this.next(run);
    });
  }

  async approve(actor: Actor, taskId: string, input: RequestMeta & { documents: { batchId: string; revision: number }[] }) {
    return this.step(actor, taskId, input, ["awaiting_approval"], async (run) => {
      const pending = run.task.pending;
      if (pending?.kind !== "approval") throw new ServiceError("INVALID_STATE", "Nothing is waiting for approval.");
      for (const d of input.documents) {
        const offered = pending.documents.find((x) => x.batchId === d.batchId);
        if (!offered) throw new ServiceError("VALIDATION_FAILED", "Only the documents offered for approval can be approved.");
        if (offered.revision !== d.revision) throw new ServiceError("STALE_REVISION", `"${offered.name}" changed since it was shown. Reload the task and review it again.`);
      }
      const selected = new Set(input.documents.map((d) => d.batchId));
      run.task = { ...run.task, pending: null };
      await this.begin(run, "approving", input.requestId, `${selected.size} of ${pending.documents.length} document(s) selected`);
      for (const d of pending.documents) {
        if (!selected.has(d.batchId)) {
          run.updateDoc(d.batchId, { message: "Not approved: you did not select it." });
          continue;
        }
        // Existing approval: one draft per retailer, idempotent per revision, refused if the document changed.
        const r = await run.tool("approve_document", { batchId: d.batchId, revision: d.revision });
        if (r.ok) {
          const view = r.value as BatchView;
          run.updateDoc(d.batchId, { status: "approved", batchStatus: view.batch.status, orderIds: view.orders.map((o) => o.id), message: `${view.orders.length} draft order(s) created, one per retailer.` });
          run.done(d.batchId, `${view.orders.length} draft order(s) created`);
        } else {
          run.updateDoc(d.batchId, { status: "approval_failed", message: r.message });
        }
        await run.save();
      }
      this.finish(run);
    });
  }

  /**
   * A typed correction for one document of the task (Phase 2, step 6), e.g. "Change Colgate quantity
   * to 30 for Raju General Store". It goes through the existing per-document command parser and the
   * shared action layer: the result is a PROPOSAL shown for confirmation (spoken/typed quantities need
   * the exact number, D-033) — never applied here. A reply that is not a change (a question, an
   * ambiguity, an unsupported request) is shown as a notice and the task carries on where it was.
   */
  async correct(actor: Actor, taskId: string, input: RequestMeta & { batchId: string; text: string }) {
    return this.step(actor, taskId, input, ["awaiting_clarification", "awaiting_approval"], async (run) => {
      const doc = run.task.documents.find((d) => d.batchId === input.batchId);
      if (!doc) throw new ServiceError("VALIDATION_FAILED", "That document is not part of this task.", { fieldErrors: { batchId: "Not in this task" } });
      if (doc.status !== "ready" && doc.status !== "needs_review") {
        throw new ServiceError("VALIDATION_FAILED", `"${doc.name}" cannot be corrected here (it is ${doc.status.replace(/_/g, " ")}).`, { fieldErrors: { batchId: "Not under review" } });
      }
      run.task = { ...run.task, pending: null, notice: null };
      await this.begin(run, "executing", input.requestId, `typed correction for ${doc.name}`);
      const r = await run.tool("run_command", { batchId: doc.batchId, text: input.text, requestId: `agent-${run.task.id}-cmd-${run.task.revision}` });
      if (!r.ok) {
        run.task = { ...run.task, notice: `${doc.name}: ${r.message} Nothing was changed.` };
        return this.next(run);
      }
      const outcome = r.value as ActionOutcome;
      if (outcome.status === "proposal_created") {
        const p = outcome.proposal;
        run.remember("proposals", [p.id]);
        run.task = {
          ...run.task,
          pending: { kind: "change", batchId: doc.batchId, proposalId: p.id, issueKey: "", question: p.preview.question, reasons: p.reasons, valueCheck: p.valueCheck ?? null, error: null },
        };
        run.move("awaiting_change_confirmation");
        return;
      }
      const notice =
        outcome.status === "clarification_required"
          ? `${outcome.message}${outcome.candidates.length ? ` (${outcome.candidates.map((c) => c.label).join("; ")})` : ""} Say it again with the exact name.`
          : outcome.status === "unsupported"
            ? outcome.reason
            : outcome.status === "answer"
              ? [outcome.message, ...outcome.items.map((i) => i.message)].join(" ")
              : "Use the approval step below to approve.";
      run.task = { ...run.task, notice: `${doc.name}: ${notice} Nothing was changed.` };
      await this.next(run);
    });
  }

  /**
   * Recovers ONE document without restarting the task (Phase 2, step 4): retry reading a document
   * that failed, timed out or was still being read elsewhere, or start manual entry for it. Other
   * documents are not re-processed; afterwards the agent asks its questions / offers approval again.
   * "Retry reading" never reads twice: if the document was read meanwhile, the result is picked up.
   */
  async recoverDocument(actor: Actor, taskId: string, input: RequestMeta & { batchId: string; action: "read" | "manual"; allowPaidExtraction?: boolean }) {
    return this.step(actor, taskId, input, ["awaiting_clarification", "awaiting_approval", "partially_completed", "failed"], async (run) => {
      if (run.task.outcome?.summary.startsWith("Not started")) throw new ServiceError("INVALID_TRANSITION", "This request was not understood as a task; start a new one.");
      const doc = run.task.documents.find((d) => d.batchId === input.batchId);
      if (!doc) throw new ServiceError("VALIDATION_FAILED", "That document is not part of this task.", { fieldErrors: { batchId: "Not in this task" } });
      const recoverable = input.action === "read" ? ["extraction_failed", "needs_manual_entry", "needs_review"] : ["extraction_failed", "needs_manual_entry"];
      if (!recoverable.includes(doc.status)) {
        throw new ServiceError("VALIDATION_FAILED", `"${doc.name}" does not need ${input.action === "read" ? "reading again" : "manual entry"} (it is ${doc.status.replace(/_/g, " ")}).`, { fieldErrors: { batchId: "Not recoverable" } });
      }
      run.task = { ...run.task, pending: null, outcome: null };
      await this.begin(run, "executing", input.requestId, `${input.action === "read" ? "retry reading" : "manual entry"}: ${doc.name}`);
      await this.fork(run, async (r) => {
        await this.recover(r, doc.batchId, input.action, input.allowPaidExtraction === true);
        await this.next(r);
      });
    });
  }

  private async recover(run: Run, batchId: string, action: "read" | "manual", allowPaid: boolean) {
    const current = await run.tool("read_document", { batchId });
    if (!current.ok) {
      run.updateDoc(batchId, { status: "needs_review", message: current.message });
      return;
    }
    const b = (current.value as BatchView).batch;
    const stale = isExtractionStale(b, this.now());
    if (action === "manual") {
      const r = await run.tool("start_manual_entry", { batchId });
      if (r.ok) {
        run.done(batchId, "manual entry started");
        run.updateDoc(batchId, { status: "pending", needsReading: false, batchStatus: "in_review", message: null });
      } else run.updateDoc(batchId, { status: "needs_review", message: `Manual entry could not start: ${r.message}` });
    } else if (b.status === "in_review") {
      run.note(`${run.docName(batchId)}: already read meanwhile; the result is used (not read again).`);
      run.updateDoc(batchId, { status: "pending", needsReading: false, batchStatus: b.status, message: null });
    } else if (b.status === "extracting" && !stale) {
      await this.waitForReading(run, batchId);
    } else if (b.status === "uploaded" || b.status === "extraction_failed" || stale) {
      run.updateDoc(batchId, { status: "pending", needsReading: true, batchStatus: b.status });
      await this.readDocument(run, batchId, allowPaid);
    } else {
      run.updateDoc(batchId, { status: "needs_review", batchStatus: b.status, message: `Cannot be read again while it is "${b.status}".` });
    }
    if (run.task.documents.find((d) => d.batchId === batchId)?.status === "pending") {
      run.views.delete(batchId);
      await this.reviewDocument(run, batchId);
    }
    await run.save();
  }

  /**
   * Cancels a task (P2: the outcome always reflects what was actually done).
   * - Waiting for the employee: cancelled now; an open proposal is withdrawn.
   * - Working (another request is running a step): cancellation is *requested*; that request
   *   finishes the operation already in progress, starts nothing new, and closes the task as
   *   cancelled, keeping and reporting everything it completed.
   * - Interrupted (server stopped mid-step): the documents' real states are re-read first, so
   *   work finished before the stop is reported, then the task is cancelled.
   */
  async cancel(actor: Actor, taskId: string, input: RequestMeta) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const task = await this.load(actor, taskId);
      if (task.state === "cancelled") return this.toView(task); // already cancelled: idempotent
      if (TERMINAL_STATES.has(task.state)) throw new ServiceError("INVALID_TRANSITION", `The task is already ${task.state.replace(/_/g, " ")}.`);
      if (input.requestId && task.handledRequests.includes(input.requestId)) return this.toView(task);
      const run = new Run(this, task, this.deps.batches.forActor(actor), actor);
      run.mayFinishCancel = false;
      const interrupted = this.toView(task).interrupted;
      // D-143: following document jobs with no check advancing it right now: nothing is working on the task itself.
      const idleFollowing = Boolean(task.following && (!task.following.until || Date.parse(task.following.until) <= this.now().getTime()));
      if (idleFollowing) run.task = { ...run.task, following: null };
      try {
        if (WORKING_STATES.has(task.state) && !interrupted && !idleFollowing) {
          if (task.cancelRequested) return this.toView(task);
          run.task = { ...run.task, cancelRequested: { at: this.now().toISOString(), by: actor.userId } };
          run.events.push(this.event(task, actor, "agent_cancel_requested", "Cancellation requested; the current step finishes, nothing new starts.", task.id, { state: task.state }));
          run.note("Cancellation requested: the step in progress will finish, then the task stops.");
          await run.save(input.requestId);
          return this.toView(run.task);
        }
        if (interrupted) await this.reconcile(run);
        await this.finishCancel(run, interrupted ? "cancelled after the server stopped" : null);
        await run.save(input.requestId);
        return this.toView(run.task);
      } catch (e) {
        // The worker saved in between (e.g. it reached a waiting state): look again.
        if (e instanceof ServiceError && e.code === "CONFLICT") continue;
        throw e;
      }
    }
    throw new ServiceError("CONFLICT", "The task kept changing while cancelling. Reload it and try again.");
  }

  /**
   * Closes a task as cancelled with an outcome built from what it actually did (`done` per
   * document, backend-confirmed). If the work had already finished, that result stands.
   */
  async finishCancel(run: Run, detail: string | null) {
    if (TERMINAL_STATES.has(run.task.state)) {
      run.note("Cancellation arrived after the work had finished; nothing was stopped.");
      return;
    }
    if (run.task.pending?.kind === "change") {
      // Withdraw the open proposal so nothing can be applied after cancelling.
      await run.tool("reject_change", { batchId: run.task.pending.batchId, proposalId: run.task.pending.proposalId });
    }
    const docs = run.task.documents;
    const completed = docs.flatMap((d) => d.done.map((x) => `${d.name}: ${x}`));
    const remaining = docs
      .filter((d) => d.status !== "approved" && d.status !== "skipped")
      .map((d) => `${d.name}: ${d.status === "reading" ? "reading was in progress (see the document page for its current state)" : d.needsReading ? "not read" : d.status === "ready" ? "ready but not approved" : d.status === "pending" ? "not checked" : (d.message ?? d.status.replace(/_/g, " "))}`);
    const summary = [
      completed.length ? `Cancelled. Completed before stopping: ${completed.join("; ")}.` : "Cancelled. This task did not change anything.",
      remaining.length ? `Not done: ${remaining.join("; ")}.` : null,
    ]
      .filter(Boolean)
      .join(" ");
    run.task = {
      ...run.task,
      pending: null,
      outcome: {
        summary,
        approved: docs.filter((d) => d.status === "approved").map((d) => `${d.name}: ${d.message ?? "approved"}`),
        manualReview: remaining,
        failed: docs.filter((d) => d.status === "extraction_failed" || d.status === "approval_failed").map((d) => `${d.name}: ${d.message ?? d.status}`),
        documents: reportRows(docs),
      },
    };
    run.move("cancelled", detail);
  }

  /** After a crash: re-read each document so work completed before the stop is known and reported. */
  private async reconcile(run: Run) {
    for (const d of run.task.documents.filter((x) => x.status !== "skipped")) {
      const r = await run.tool("read_document", { batchId: d.batchId });
      if (!r.ok) continue;
      const v = r.value as BatchView;
      const b = v.batch;
      if (d.needsReading && b.status === "in_review") run.updateDoc(d.batchId, { needsReading: false, batchStatus: b.status, done: [...d.done, "read (now in review; finished before the server stopped)"] });
      else if (d.status !== "approved" && b.status === "populated" && b.population && d.revision === b.population.revision) {
        run.updateDoc(d.batchId, { status: "approved", batchStatus: b.status, orderIds: v.orders.map((o) => o.id), message: `${v.orders.length} draft order(s) created, one per retailer.`, done: [...d.done, `${v.orders.length} draft order(s) created (finished before the server stopped)`] });
      } else run.updateDoc(d.batchId, { batchStatus: b.status });
    }
  }

  async retry(actor: Actor, taskId: string, input: RequestMeta) {
    const task = await this.load(actor, taskId);
    const interrupted = this.toView(task).interrupted;
    if (!(task.state === "failed" || task.state === "partially_completed" || interrupted)) {
      throw new ServiceError("INVALID_TRANSITION", "There is nothing to retry: the task is waiting for you or already finished.");
    }
    if (!interrupted && input.revision !== task.revision) throw new ServiceError("STALE_REVISION", "The task changed since you loaded it. Reload it.");
    if (input.requestId && task.handledRequests.includes(input.requestId)) return this.toView(task);
    if (task.outcome?.summary.startsWith("Not started")) throw new ServiceError("INVALID_TRANSITION", "This request was not understood as a task; start a new one.");
    if (task.cancelRequested) throw new ServiceError("INVALID_TRANSITION", "Cancellation was requested for this task; cancel it to close it.");
    const run = new Run(this, task, this.deps.batches.forActor(actor), actor);
    return this.guard(
      run,
      async () => {
        if (interrupted) run.move("failed", "interrupted (server stopped while working)");
        run.task = { ...run.task, outcome: null, pending: null };
        await this.begin(run, "gathering", input.requestId, "retry");
        await this.gather(run);
      },
      input.requestId,
    );
  }

  // ---------------------------------------------------------------------------
  // Steps

  private async gather(run: Run) {
    const r = await run.tool("list_documents", {});
    if (!r.ok) {
      run.move("failed", "could not list documents");
      run.task = { ...run.task, outcome: { summary: `Could not list documents: ${r.message}`, approved: [], manualReview: [], failed: [] } };
      return;
    }
    const batches = r.value as Batch[];
    const { day, timezone, includeEarlier } = run.task.scope;
    const now = this.now();
    const chosen = batches.filter((b) => dayIn(b.createdAt, timezone) === day || (includeEarlier && OPEN_BATCH_STATUSES.has(b.status)));
    const previous = new Map(run.task.documents.map((d) => [d.batchId, d]));
    const documents: AgentDocument[] = chosen
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((b) => {
        const before = previous.get(b.id);
        const skip = b.status === "populated" ? "Already has draft orders (approved earlier)." : b.status === "cancelled" ? "Upload was cancelled." : null;
        return {
          batchId: b.id,
          name: b.document.originalName,
          uploadedAt: b.createdAt,
          batchStatus: b.status,
          status: before?.status === "approved" ? "approved" : skip ? "skipped" : "pending",
          needsReading: b.status === "uploaded" || b.status === "extraction_failed" || isExtractionStale(b, now),
          revision: b.revision,
          retailers: [],
          blocking: [],
          warnings: [],
          message: before?.status === "approved" ? before.message : skip,
          orderIds: before?.orderIds ?? [],
          done: before?.done ?? [],
        };
      });
    run.remember("batches", documents.map((d) => d.batchId));
    run.task = { ...run.task, documents };
    run.note(`Found ${documents.length} document(s) for ${day}${includeEarlier ? " and earlier documents still waiting" : ""}.`);

    if (documents.length === 0) {
      const waiting = batches.filter((b) => OPEN_BATCH_STATUSES.has(b.status)).length;
      if (!includeEarlier && waiting > 0) {
        const q: AgentQuestion = {
          id: this.newId(),
          kind: "scope",
          text: `No documents were uploaded today (${day}). ${waiting} earlier document(s) are still waiting. Process those instead? Answer yes or no.`,
          expects: "yes_no",
          attempts: 0,
          error: null,
        };
        run.task = { ...run.task, pending: { kind: "question", question: q } };
        run.move("awaiting_clarification", "no documents today");
        return;
      }
      run.task = { ...run.task, outcome: { summary: `No documents to process for ${day}.`, approved: [], manualReview: [], failed: [] } };
      run.move("completed", "nothing to do");
      return;
    }
    run.move("planning");
    this.plan(run);
  }

  private plan(run: Run) {
    const info = run.api.extractionInfo();
    const docs = run.task.documents;
    const active = docs.filter((d) => d.status === "pending");
    if (active.length === 0) {
      this.finish(run, "Nothing to do: every document is already approved or cancelled.");
      return;
    }
    const reading = active.filter((d) => d.needsReading);
    const steps: string[] = [];
    if (reading.length) {
      const names = reading.map((d) => d.name).join(", ");
      steps.push(
        !info.enabled
          ? `${reading.length} document(s) need reading (${names}), but automatic reading is turned off — they will be listed for manual entry.`
          : info.external
            ? `Read ${reading.length} document(s) (${names}) with ${info.provider}, a PAID external service — only if you allow it below.`
            : `Read ${reading.length} document(s) (${names}) with the ${info.provider} reader (offline, no cost).`,
      );
    }
    steps.push(`Check ${active.length} document(s) for missing or unclear details and ask you about each one. Every change is shown to you first.`);
    steps.push("Show the draft orders — one per retailer, never combined — for your approval. Nothing is created until you approve.");
    for (const d of docs.filter((x) => x.status !== "pending")) steps.push(`Skip "${d.name}": ${d.message ?? d.status}`);
    const documents: PlanDocument[] = docs.map((d) => {
      if (d.status !== "pending") return { batchId: d.batchId, name: d.name, uploadedAt: d.uploadedAt, batchStatus: d.batchStatus, action: "skip", note: d.message ?? d.status };
      if (d.needsReading) {
        const how = !info.enabled ? "needs reading, but automatic reading is turned off (manual entry)" : info.external ? `will be read with ${info.provider} (PAID, only if allowed)` : `will be read with the ${info.provider} reader (offline, no cost)`;
        return { batchId: d.batchId, name: d.name, uploadedAt: d.uploadedAt, batchStatus: d.batchStatus, action: "read", note: d.batchStatus === "extraction_failed" ? `reading failed before; ${how}` : how };
      }
      if (d.batchStatus === "extracting") return { batchId: d.batchId, name: d.name, uploadedAt: d.uploadedAt, batchStatus: d.batchStatus, action: "wait", note: "already being read; the agent waits for that reading instead of starting another" };
      return { batchId: d.batchId, name: d.name, uploadedAt: d.uploadedAt, batchStatus: d.batchStatus, action: "check", note: "already read; will be checked" };
    });
    run.task = {
      ...run.task,
      pending: { kind: "plan", steps, needsExtraction: reading.map((d) => d.name), paidExtraction: info.enabled && info.external && reading.length > 0, extractionEnabled: info.enabled, documents },
    };
    run.move("awaiting_plan_confirmation");
  }

  private async execute(run: Run, allowPaid: boolean) {
    for (const doc of run.task.documents.filter((d) => d.status === "pending")) {
      if (doc.needsReading) await this.readDocument(run, doc.batchId, allowPaid);
      else if (doc.batchStatus === "extracting") await this.waitForReading(run, doc.batchId);
    }
    if (this.jobsOn(run)) {
      // D-143: the readings this request started run together, each within the job runner's own budget; whatever is
      // still running afterwards is followed by the scheduler (D-144) instead of holding this request.
      await Promise.allSettled(run.finishers.splice(0).map((f) => f()));
      if (await this.collectReadings(run)) return;
    }
    for (const doc of run.task.documents.filter((d) => d.status === "pending")) await this.reviewDocument(run, doc.batchId);
    await run.save();
    await this.next(run);
  }

  /**
   * Reads one document with the existing extraction service. The document shows "reading" while
   * it runs; a read longer than `readTimeoutMs` is reported as timed out (the extraction itself may
   * still finish later — "Retry reading" then just picks up the result, it does not read twice).
   */
  private async readDocument(run: Run, batchId: string, allowPaid: boolean) {
    const info = run.api.extractionInfo();
    if (!info.enabled) {
      run.updateDoc(batchId, { status: "needs_manual_entry", needsReading: false, message: "Automatic reading is turned off on this installation. Enter this document manually." });
      return;
    }
    if (info.external && !allowPaid) {
      run.updateDoc(batchId, { status: "needs_manual_entry", needsReading: false, message: "Not read: reading it uses a paid external service and you did not allow that." });
      return;
    }
    run.updateDoc(batchId, { status: "reading", message: `Reading with the ${info.provider} reader…` });
    await run.save(); // the document shows "reading" while it runs
    if (this.jobsOn(run)) {
      // D-143: through the job system — the backend creates the job, runs it, falls back, recovers. The agent keeps the
      // job id and follows it; it does not read the document itself.
      const started = await run.tool("start_reading", { batchId });
      if (!started.ok) {
        run.updateDoc(batchId, { status: "extraction_failed", needsReading: false, message: started.message });
        await run.save();
        return;
      }
      run.finishers.push((started.value as { finish: () => Promise<unknown> }).finish);
      const jobId = await this.jobIdOf(run, batchId);
      run.updateDoc(batchId, { needsReading: false, jobId, message: "Being read (processing job started)." });
      run.done(batchId, "reading started");
      await run.save();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([
      run.tool("extract_document", { batchId }),
      new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), this.timings.readTimeoutMs))),
    ]).finally(() => clearTimeout(timer));
    if (r === TIMED_OUT) {
      run.updateDoc(batchId, {
        status: "extraction_failed",
        needsReading: false,
        message: `Reading did not finish within ${Math.round(this.timings.readTimeoutMs / 1000)} s. It may still finish; use "Retry reading" to check (it will not read the document twice).`,
      });
    } else if (r.ok) {
      const b = r.value as Batch;
      run.done(batchId, b.status === "in_review" ? "read (now in review)" : `reading attempted, failed: ${b.extraction?.error ?? b.status}`);
      run.updateDoc(batchId, b.status === "in_review" ? { batchStatus: b.status, needsReading: false, status: "pending", message: null } : { batchStatus: b.status, needsReading: false, status: "extraction_failed", message: b.extraction?.error ?? `Could not be read (${b.status}).` });
    } else {
      run.updateDoc(batchId, { status: "extraction_failed", needsReading: false, message: r.message });
    }
    await run.save(); // checkpoint after each document
  }

  /** Another operation is already reading this document: wait for it instead of reading again. */
  private async waitForReading(run: Run, batchId: string) {
    run.updateDoc(batchId, { status: "reading", message: "Being read by another operation; waiting for it (not reading it twice)." });
    await run.save();
    if (this.jobsOn(run)) {
      // D-143: follow the job already reading it, by its id, instead of polling for a fixed time.
      run.updateDoc(batchId, { jobId: await this.jobIdOf(run, batchId) });
      await run.save();
      return;
    }
    const until = Date.now() + this.timings.waitForReadingMs;
    for (;;) {
      const r = await run.quietRead(batchId);
      const b = r.ok ? (r.value as BatchView).batch : null;
      if (b && b.status !== "extracting") {
        run.note(`${run.docName(batchId)}: the other reading finished (${b.status}).`);
        run.updateDoc(batchId, b.status === "in_review" ? { batchStatus: b.status, status: "pending", message: null } : b.status === "extraction_failed" ? { batchStatus: b.status, status: "extraction_failed", message: b.extraction?.error ?? "Reading failed." } : { batchStatus: b.status, status: "pending", message: null });
        break;
      }
      if (!r.ok || Date.now() >= until) {
        run.updateDoc(batchId, { status: "needs_review", message: r.ok ? `Still being read by another operation after ${Math.round(this.timings.waitForReadingMs / 1000)} s. Use "Retry reading" later.` : r.message });
        break;
      }
      await sleep(this.timings.pollMs);
    }
    await run.save();
  }

  /** Reads one document through the service and records its retailers, lines and issues. */
  private async reviewDocument(run: Run, batchId: string) {
    const r = await run.tool("read_document", { batchId });
    if (!r.ok) {
      run.updateDoc(batchId, { status: "needs_review", message: r.message });
      return;
    }
    const view = r.value as BatchView;
    run.views.set(batchId, view);
    const b = view.batch;
    if (b.status === "populated") return run.updateDoc(batchId, { batchStatus: b.status, status: "skipped", message: "Already has draft orders." });
    if (b.status === "cancelled") return run.updateDoc(batchId, { batchStatus: b.status, status: "skipped", message: "Upload was cancelled." });
    if (b.status === "extracting") return run.updateDoc(batchId, { batchStatus: b.status, status: "needs_review", message: "Still being read by another operation. Use \"Retry reading\" later." });
    if (b.status !== "in_review" || !b.review) return run.updateDoc(batchId, { batchStatus: b.status, status: "needs_review", message: `Cannot be checked while it is "${b.status}".` });
    const review = b.review;
    const label = (s: { value: string | number | null; raw: string | null }) => (s.value === null ? (s.raw ? `"${s.raw}"?` : "?") : String(s.value));
    const opt = (s: { value: string | number | null; raw: string | null; status: string }) => (s.status === "present" || s.status === "unclear" ? label(s) : null);
    const line = (x: (typeof review.rows)[number]) => ({ product: label(x.productName), quantity: label(x.quantity), unit: label(x.unit), rate: opt(x.rate), scheme: opt(x.discountOrScheme), rowId: x.id });
    const retailers: AgentDocument["retailers"] = review.groups.map((g) => ({
      name: g.retailerName.value ?? (g.retailerName.raw ? `${g.retailerName.raw}?` : "(no retailer name)"),
      groupId: g.id,
      delivery: opt(g.deliveryOrInstructions),
      lines: review.rows.filter((x) => x.groupId === g.id).map(line),
    }));
    const unassigned = review.rows.filter((x) => x.groupId === null);
    if (unassigned.length) retailers.push({ name: "Not linked to a retailer", groupId: null, delivery: null, lines: unassigned.map(line) });
    run.remember("rows", review.rows.map((x) => x.id));
    run.remember("groups", review.groups.map((g) => g.id));
    run.updateDoc(batchId, {
      batchStatus: b.status,
      revision: b.revision,
      retailers,
      blocking: view.issues.filter((i) => i.severity === "blocking").map((i) => i.message),
      warnings: view.issues.filter((i) => i.severity === "warning").map((i) => i.message),
      status: view.proposed?.canConfirm ? "ready" : "needs_review",
      message: view.proposed?.canConfirm ? "Ready for approval." : null,
    });
  }

  /** Asks the next answerable question, or moves on to approval. */
  /** D-146: whether this task's organisation reads through document jobs (DOCUMENT_JOBS_ORGS may limit it). */
  private jobsOn(run: Run): boolean {
    return this.deps.batches.jobsEnabledFor(run.task.orgId);
  }

  /** The document's current job (the newest), read through the org-scoped service; null without one. */
  private async jobIdOf(run: Run, batchId: string): Promise<string | null> {
    const jobs = await run.api.jobs(batchId).catch(() => []);
    return jobs[0]?.id ?? null;
  }

  /**
   * D-143: takes in what the documents' jobs have done: a read document goes on to its checks, a failed reading is
   * reported with the backend's own reason, anything still reading is followed. Returns true while the task follows
   * readings (saved, held by no request; the scheduler's tick advances it, D-144).
   */
  private async collectReadings(run: Run): Promise<boolean> {
    for (const doc of run.task.documents.filter((d) => d.status === "reading")) {
      const r = await run.quietRead(doc.batchId);
      if (!r.ok) {
        run.updateDoc(doc.batchId, { status: "needs_review", message: r.message });
        continue;
      }
      const b = (r.value as BatchView).batch;
      if (b.status === "extracting") continue;
      run.views.delete(doc.batchId);
      if (b.status === "in_review") {
        run.done(doc.batchId, "read (now in review)");
        run.updateDoc(doc.batchId, { batchStatus: b.status, status: "pending", message: null });
      } else if (b.status === "extraction_failed") {
        run.updateDoc(doc.batchId, { batchStatus: b.status, status: "extraction_failed", message: b.extraction?.error ?? "Reading failed." });
      } else run.updateDoc(doc.batchId, { batchStatus: b.status, status: "pending", message: null });
    }
    const still = run.task.documents.filter((d) => d.status === "reading");
    if (still.length) {
      if (!run.task.following) run.note(`Following ${still.length} document(s) still being processed; progress is shown as the backend reports it.`);
      run.task = { ...run.task, following: { since: run.task.following?.since ?? this.now().toISOString(), until: null, scope: this.deps.batches.jobScopeName } };
      await run.save();
      return true;
    }
    if (run.task.following) run.task = { ...run.task, following: null };
    return false;
  }

  private async next(run: Run) {
    for (const doc of run.task.documents.filter((d) => d.status === "needs_review" || d.status === "ready")) {
      let view = run.views.get(doc.batchId);
      if (!view) {
        await this.reviewDocument(run, doc.batchId);
        view = run.views.get(doc.batchId);
      }
      if (!view?.batch.review) continue;
      const review0 = view.batch.review;
      const groupNames = review0.groups.map((g) => g.retailerName.value).filter((n): n is string => Boolean(n));
      const labelOf = (rowId: string) => {
        const r = review0.rows.find((x) => x.id === rowId);
        return r ? `"${r.productName.value ?? r.productName.raw ?? "unnamed product"}" (${r.quantity.value ?? r.quantity.raw ?? "?"} ${r.unit.value ?? r.unit.raw ?? ""})`.replace(" )", ")") : "this line";
      };
      // 0. D-143: a retailer section that looks like one on record, or whose name is unclear: the backend's own
      // placement question. The answer goes back to the backend, which validates it; nothing is merged or guessed.
      // Only where there is something on record to choose from: a missing or unreadable name with no look-alike is the
      // field question below ("say the retailer's name").
      const pq = nextQuestion(review0);
      const placed = pq && pq.target !== null ? review0.understanding?.placements.find((p) => p.groupId === pq.target) : undefined;
      if (pq && pq.target !== null && (placed?.candidates.length ?? 0) > 0 && !run.task.skipped.includes(`${doc.batchId}:${pq.target}:placement`)) {
        return this.ask(run, {
          kind: "placement",
          text: `${doc.name}: ${pq.text} Say ${pq.options.map((o) => `"${o.label}"`).join(" or ")} — or "skip" to leave it for manual review.`,
          batchId: doc.batchId,
          target: { kind: "group", id: pq.target, field: "retailerName" },
          expects: "choice",
          choices: pq.options.map((o) => o.label),
          placement: { options: pq.options },
        });
      }
      // 1. Lines not linked to any retailer: ask which retailer on this document they belong to.
      const loose = review0.rows.find((x) => x.groupId === null && !run.task.skipped.includes(`${doc.batchId}:${x.id}:assign`));
      if (loose && groupNames.length) {
        return this.ask(run, {
          kind: "assign",
          text: `${doc.name}: the line ${labelOf(loose.id)} is not linked to a retailer. Which retailer is it for? Say one of: ${groupNames.join(", ")} — or "skip" to leave it for manual review.`,
          batchId: doc.batchId,
          target: { kind: "row", id: loose.id, field: "retailerName" },
          expects: "retailer",
          choices: groupNames,
        });
      }
      const issue = view.issues.find((i) => i.severity === "blocking" && ANSWERABLE[i.code] && (i.rowId || i.groupId) && !run.task.skipped.includes(issueKey(doc.batchId, i)));
      if (!issue) {
        // 2. Warnings worth a question (they do not block approval): unrecognised units, duplicate lines.
        const unit = view.issues.find((i) => i.code === "UNIT_UNRECOGNISED" && i.rowId && !run.task.skipped.includes(`${doc.batchId}:${i.rowId}:unit-check`));
        if (unit) {
          return this.ask(run, {
            kind: "unit",
            text: `${doc.name}: ${unit.message} Say a known unit (e.g. box, pcs, kg, case) to correct it, or "keep" to keep it as written.`,
            batchId: doc.batchId,
            target: { kind: "row", id: unit.rowId!, field: "unit" },
            expects: "unit_or_keep",
          });
        }
        const dup = view.issues.find((i) => i.code === "DUPLICATE_PRODUCT_ROW" && i.rowId && !run.task.skipped.includes(`${doc.batchId}:${i.rowId}:duplicate`));
        if (dup) {
          return this.ask(run, {
            kind: "duplicate",
            text: `${doc.name}: ${dup.message} Say "remove" to delete the second line ${labelOf(dup.rowId!)}, or "keep" to keep both.`,
            batchId: doc.batchId,
            target: { kind: "row", id: dup.rowId!, field: "productName" },
            expects: "remove_or_keep",
          });
        }
        continue;
      }
      const spec = ANSWERABLE[issue.code]!;
      const review = view.batch.review;
      const row = issue.rowId ? review.rows.find((x) => x.id === issue.rowId) : undefined;
      const group = review.groups.find((g) => g.id === (row ? row.groupId : issue.groupId));
      const where = `${doc.name} — ${group?.retailerName.value ?? "unnamed retailer"}`;
      const hint = spec.expects === "number" ? "Say the number" : spec.expects === "unit" ? "Say the unit (e.g. box, pcs, kg)" : `Say the ${FIELD_WORD[spec.field]}`;
      const q: AgentQuestion = {
        id: this.newId(),
        kind: "field",
        text: `${where}: ${issue.message} ${hint}, or "skip" to leave it for manual review.`,
        batchId: doc.batchId,
        target: row ? { kind: "row", id: row.id, field: spec.field } : { kind: "group", id: issue.groupId!, field: spec.field },
        expects: spec.expects,
        attempts: 0,
        error: null,
      };
      run.task = { ...run.task, pending: { kind: "question", question: q } };
      run.move("awaiting_clarification");
      return;
    }
    const ready = run.task.documents.filter((d) => d.status === "ready");
    if (ready.length === 0) {
      this.finish(run);
      return;
    }
    run.task = {
      ...run.task,
      pending: { kind: "approval", documents: ready.map((d) => ({ batchId: d.batchId, name: d.name, revision: d.revision!, retailers: d.retailers.map((x) => x.name) })) },
    };
    run.move("awaiting_approval");
  }

  private ask(run: Run, q: Omit<AgentQuestion, "id" | "attempts" | "error">) {
    run.task = { ...run.task, pending: { kind: "question", question: { ...q, id: this.newId(), attempts: 0, error: null } } };
    run.move("awaiting_clarification");
  }

  private async answerScope(run: Run, q: AgentQuestion, answer: string, requestId?: string) {
    if (/^(?:yes|yeah|yep|ok(?:ay)?|sure|haan|ha|ji)\b/i.test(answer)) {
      run.task = { ...run.task, pending: null, scope: { ...run.task.scope, includeEarlier: true } };
      await this.begin(run, "gathering", requestId, "include earlier documents");
      return this.gather(run);
    }
    if (/^(?:no|nope|nahi|na)\b/i.test(answer)) {
      run.task = { ...run.task, pending: null, outcome: { summary: "Nothing processed: no documents were uploaded today and you chose not to process earlier ones.", approved: [], manualReview: [], failed: [] } };
      run.move("completed", "declined earlier documents");
      return;
    }
    run.task = { ...run.task, pending: { kind: "question", question: { ...q, attempts: q.attempts + 1, error: 'Please answer "yes" or "no".' } } };
  }

  private async answerField(run: Run, q: AgentQuestion, answer: string, requestId?: string) {
    const key =
      q.kind === "assign" ? `${q.batchId}:${q.target!.id}:assign` : q.kind === "placement" ? `${q.batchId}:${q.target!.id}:placement` : q.kind === "unit" ? `${q.batchId}:${q.target!.id}:unit-check` : q.kind === "duplicate" ? `${q.batchId}:${q.target!.id}:duplicate` : `${q.batchId}:${q.target!.id}:${q.target!.field}`;
    // "keep" acknowledges a warning (unit as written, both duplicate lines): nothing changes.
    if ((q.kind === "unit" || q.kind === "duplicate") && /^(?:keep|keep it|keep both|ok|fine)\b/i.test(answer)) {
      run.note(`Kept as written: ${q.text.split(": ")[1]?.split(" Say ")[0] ?? q.text}`);
      run.task = { ...run.task, skipped: [...run.task.skipped, key], pending: null };
      await this.begin(run, "executing", requestId);
      return this.next(run);
    }
    if (/^(?:skip|leave it|later|pass)\b/i.test(answer)) {
      run.note(`Skipped: ${q.text.split(": ")[0]} — left for manual review.`);
      run.task = { ...run.task, skipped: [...run.task.skipped, key], pending: null };
      await this.begin(run, "executing", requestId);
      return this.next(run);
    }
    const reject = async (error: string) => {
      const attempts = q.attempts + 1;
      if (attempts >= MAX_ANSWER_ATTEMPTS) {
        run.note(`No valid answer after ${attempts} tries; left for manual review.`, false);
        run.task = { ...run.task, skipped: [...run.task.skipped, key], pending: null };
        if (run.task.state !== "executing") await this.begin(run, "executing", requestId);
        return this.next(run);
      }
      run.task = { ...run.task, pending: { kind: "question", question: { ...q, attempts, error } } };
      if (run.task.state !== "awaiting_clarification") run.move("awaiting_clarification", "answer not accepted");
    };
    if (q.kind === "placement") return this.answerPlacement(run, q, answer, reject, requestId);
    let value = answer;
    let action: Record<string, unknown> | null = null;
    const t = q.target!;
    if (q.kind === "assign") {
      // Resolve against the retailers on THIS document only (never invents a retailer).
      const view = run.views.get(q.batchId!) ?? ((await run.quietRead(q.batchId!)) as { ok: true; value: BatchView }).value;
      const review = view?.batch.review;
      if (!review) return reject("This document can no longer be changed here.");
      const res = resolveRetailer(review, answer);
      if (res.kind === "ambiguous") return reject(`"${answer}" matches more than one retailer (${res.candidates.map((c) => c.label).join(", ")}). Say the full name.`);
      if (res.kind === "not_found") return reject(`"${answer}" is not a retailer on this document. Say one of: ${(q.choices ?? []).join(", ")}.`);
      action = { action: "move_order_line", product: { id: t.id }, to_retailer: { id: res.id } };
    } else if (q.kind === "duplicate") {
      if (!/^(?:remove|delete|remove it|delete it)\b/i.test(answer)) return reject('Please say "remove" or "keep".');
      action = { action: "remove_order_line", product: { id: t.id } };
    } else if (q.expects === "number") {
      const words = answer.toLowerCase().replace(/[.?!]+$/, "").split(/\s+/).filter(Boolean);
      const n = readNumber(words);
      if (!n || n.used !== words.length) return reject("Please answer with one number, e.g. 12.");
      value = n.value;
    } else if (!answer || answer.length > 120) return reject("Please give a short answer.");
    action ??=
      t.kind === "group"
        ? { action: "update_retailer", retailer: { id: t.id }, field: "retailer_name", new_value: value }
        : { action: "update_order_line", product: { id: t.id }, field: t.field === "productName" ? "product_name" : t.field, new_value: value };
    run.task = { ...run.task, pending: null };
    await this.begin(run, "executing", requestId);
    // Through the shared action layer: validated, previewed, never applied without confirmation.
    const r = await run.tool("propose_change", { batchId: q.batchId, action, requestId: `agent-${run.task.id}-${q.id}-${q.attempts}` });
    if (!r.ok) {
      if (r.code === "VALIDATION_FAILED") return reject(r.message);
      run.note(`Could not prepare the change: ${r.message}`, false);
      run.views.delete(q.batchId!);
      await this.reviewDocument(run, q.batchId!);
      return this.next(run);
    }
    const outcome = r.value as ActionOutcome;
    if (outcome.status !== "proposal_created") return reject("That answer could not be applied to this line. Try again or say skip.");
    const p = outcome.proposal;
    run.remember("proposals", [p.id]);
    run.task = {
      ...run.task,
      pending: { kind: "change", batchId: q.batchId!, proposalId: p.id, issueKey: key, question: p.preview.question, reasons: p.reasons, valueCheck: p.valueCheck ?? null, error: null },
    };
    run.move("awaiting_change_confirmation");
  }

  /**
   * D-143: the person's answer to a placement question, matched to one of the backend's own options (never a free
   * name), then submitted to the backend, which validates it against the document's current revision. A refused answer
   * is asked again; an accepted one is the person's decision, recorded by the backend with its audit.
   */
  private async answerPlacement(run: Run, q: AgentQuestion, answer: string, reject: (error: string) => Promise<void>, requestId?: string) {
    const options = q.placement?.options ?? [];
    const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9\u0900-\u097f]+/g, " ").trim();
    const said = norm(answer);
    const known = options.filter((o) => o.choice.kind === "known");
    // "No" / "new" / "different" / "none" → the new-store option; "yes" / "same" → the one store on record (only when
    // there is exactly one); otherwise the store's name, as on record (or a clear start of it).
    const saysNew = /^(?:no|nahi|nahin|na|new|a new one|new retailer|new store|naya|nayi|alag|different|none|neither)\b/.test(said);
    const saysYes = /^(?:yes|haan|han|ha|ji|same|wahi|vahi|correct|right)\b/.test(said);
    const nameOf = (o: (typeof options)[number]) => norm(o.choice.kind === "known" ? o.choice.name : o.label);
    const matches = saysNew
      ? options.filter((o) => o.choice.kind === "new")
      : saysYes && known.length === 1
        ? known
        : said.length >= 3
          ? known.filter((o) => nameOf(o) === said || nameOf(o).startsWith(said) || said.startsWith(nameOf(o)) || norm(o.label) === said)
          : [];
    if (matches.length !== 1) return reject(`Please say one of: ${options.map((o) => `"${o.label}"`).join(", ")} — or "skip".`);
    const view = ((await run.quietRead(q.batchId!)) as { ok: true; value: BatchView }).value;
    if (!view?.batch.review) return reject("This document can no longer be changed here.");
    run.task = { ...run.task, pending: null };
    await this.begin(run, "executing", requestId);
    const r = await run.tool("answer_placement", { batchId: q.batchId, target: q.target!.id, choice: matches[0].choice, revision: view.batch.revision });
    if (!r.ok) {
      if (r.code === "VALIDATION_FAILED" || r.code === "STALE_REVISION") {
        run.task = { ...run.task, pending: { kind: "question", question: { ...q, attempts: q.attempts + 1, error: r.message } } };
        run.move("awaiting_clarification", "answer not accepted");
        return;
      }
      run.note(`Not recorded: ${r.message}`, false);
    } else {
      run.note(`Recorded (by the backend): ${matches[0].label}.`);
      run.done(q.batchId!, `retailer confirmed: ${matches[0].label}`);
    }
    run.views.delete(q.batchId!);
    await this.reviewDocument(run, q.batchId!);
    return this.next(run);
  }

  /** Final report from backend-confirmed document states only. */
  private finish(run: Run, note?: string) {
    const docs = run.task.documents;
    const approved = docs.filter((d) => d.status === "approved").map((d) => `${d.name}: ${d.message ?? "approved"}`);
    const failed = docs.filter((d) => d.status === "extraction_failed" || d.status === "approval_failed").map((d) => `${d.name}: ${d.message ?? d.status}`);
    const manual = docs
      .filter((d) => d.status === "needs_manual_entry" || d.status === "needs_review" || d.status === "ready" || d.status === "pending" || d.status === "reading")
      .map((d) => `${d.name}: ${d.message ?? (d.blocking.length ? d.blocking.join(" ") : "needs review")}`);
    const state: AgentState = failed.length && !approved.length && !manual.length ? "failed" : failed.length || manual.length ? "partially_completed" : "completed";
    const parts = [note, approved.length ? `Approved: ${approved.length} document(s).` : null, manual.length ? `Needs your attention: ${manual.length}.` : null, failed.length ? `Failed: ${failed.length}.` : null].filter(Boolean);
    run.task = { ...run.task, pending: null, outcome: { summary: parts.join(" ") || "Done.", approved, manualReview: manual, failed, documents: reportRows(docs) } };
    run.move(state);
  }

  // ---------------------------------------------------------------------------
  // Plumbing

  private async load(actor: Actor, taskId: string): Promise<AgentTask> {
    const task = await this.repo.getAgentTask(taskId);
    // Another organisation's (or another user's) task looks like it does not exist.
    if (!task || task.orgId !== actor.orgId || task.createdBy !== actor.userId) throw new ServiceError("NOT_FOUND", "Task not found.");
    return task;
  }

  /** Common checks for a step: owner, expected state, current revision, replayed request. */
  private async step(actor: Actor, taskId: string, input: RequestMeta, allowed: AgentState[], work: (run: Run) => Promise<void>): Promise<AgentTaskView> {
    const task = await this.load(actor, taskId);
    if (input.requestId && task.handledRequests.includes(input.requestId)) return this.toView(task); // retried request
    if (!allowed.includes(task.state)) throw new ServiceError("INVALID_TRANSITION", `The task is "${task.state.replace(/_/g, " ")}"; that action is not possible now.`);
    if (input.revision !== task.revision) throw new ServiceError("STALE_REVISION", "The task changed since you loaded it. Reload it.");
    return this.guard(new Run(this, task, this.deps.batches.forActor(actor), actor), work, input.requestId);
  }

  /**
   * Starts the work of a step: moves into a working state and saves it with a lease, BEFORE any
   * tool runs. That save is the claim (revision-checked: of two concurrent requests only one gets
   * past it), and it makes the work visible, so a cancel arriving now is recorded as a request
   * that the worker honours with an accurate report (P2) instead of closing the task under it.
   */
  private async begin(run: Run, state: AgentState, requestId?: string, detail: string | null = null) {
    run.move(state, detail);
    await this.claim(run, requestId);
  }

  /**
   * Claims the task before doing any work: a revision-checked save that also records the
   * request id. Of two concurrent requests that saw the same revision, only one gets past
   * this point, so no step (extraction, proposal, approval) can run twice.
   */
  private async claim(run: Run, requestId?: string) {
    try {
      await run.save(requestId);
    } catch (e) {
      if (e instanceof ServiceError && e.code === "CONFLICT") throw new ServiceError("STALE_REVISION", "Another request is already working on this task. Reload it.");
      if (e instanceof TaskCancelled) throw new ServiceError("INVALID_TRANSITION", "The task was cancelled.");
      throw e;
    }
  }

  /**
   * Runs work and saves. An unexpected error is recorded on the task (failed, with the reason)
   * instead of leaving it half-done; a conflict (e.g. cancelled meanwhile) or a refused tool is
   * reported to the caller.
   */
  /**
   * Continues `work` in the background (Phase 2) or, without background mode, right here. The
   * task was already claimed and saved in a working state, so the request can return now; the
   * background run renews the lease, saves after each step and records any failure on the task.
   */
  private async fork(run: Run, work: (run: Run) => Promise<void>) {
    if (!this.deps.background) return work(run);
    run.detached = true;
    const job = Promise.resolve().then(async () => {
      run.startHeartbeat(this.timings.heartbeatMs);
      try {
        await this.guard(run, work, undefined, true);
      } catch (e) {
        // guard already recorded the failure on the task where possible; never let it vanish silently.
        console.error("agent background step failed", e instanceof Error ? e.message : "unknown");
      } finally {
        run.stopHeartbeat();
      }
    });
    this.running.add(job);
    void job.finally(() => this.running.delete(job));
  }

  /** Resolves when no background work is running (tests, graceful shutdown). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  private async guard(run: Run, work: (run: Run) => Promise<void>, requestId?: string, background = false): Promise<AgentTaskView> {
    try {
      await work(run);
      if (run.detached && !background) return this.toView(run.task); // continues in the background
      await run.save(requestId);
      return this.toView(run.task);
    } catch (error) {
      if (error instanceof TaskCancelled) return this.toView(run.task); // stopped by a cancellation request; outcome is accurate
      // Refused by the one-active-task rule at the claim: nothing was saved and no tool ran.
      if (error instanceof ServiceError && error.code === "TASK_ACTIVE") throw error;
      if (error instanceof ServiceError && error.code === "CONFLICT") throw error;
      // A refusal before anything was done (stale request, invalid input) leaves the task as it was.
      if (error instanceof ServiceError && error.code !== "TOOL_REJECTED" && !run.acted) throw error;
      if (TERMINAL_STATES.has(run.task.state)) throw error;
      const message = error instanceof Error ? error.message : "unknown error";
      run.note(`Stopped by an error: ${message}`, false);
      run.task = {
        ...run.task,
        pending: null,
        outcome: { summary: `Failed: ${message} Completed steps are kept; you can retry.`, approved: run.task.documents.filter((d) => d.status === "approved").map((d) => d.name), manualReview: [], failed: [], documents: reportRows(run.task.documents) },
      };
      try {
        run.move("failed", "error");
      } catch {
        // already in a state that cannot fail; keep it
      }
      await run.save(requestId).catch(() => undefined);
      if (error instanceof ServiceError) throw error;
      throw new ServiceError("INVALID_STATE", "The task stopped because of an unexpected error. It was saved as failed; you can retry.");
    }
  }
}

/** Thrown inside a run after it closed the task because cancellation was requested (P2). */
class TaskCancelled extends Error {}

const issueKey = (batchId: string, i: Issue) => `${batchId}:${i.rowId ?? i.groupId}:${i.field ?? ""}`;
