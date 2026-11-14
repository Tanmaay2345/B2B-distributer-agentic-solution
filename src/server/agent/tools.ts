import { z } from "zod";
import type { AgentTask } from "@/domain/agent";
import { EDITABLE_LINE_FIELDS } from "@/domain/actions";
import type { BatchService } from "../service";
import { ServiceError } from "../service";

/**
 * The agent's only way to touch the application (D-034). A closed allowlist of typed
 * tools, each backed by the existing org-scoped service (`BatchService.forActor`): the
 * agent never reads storage directly, never runs code, and every change of order data
 * goes through the shared action layer as a proposal the employee confirms.
 *
 * Every call: tool name in the allowlist → strict argument schema → every id must have
 * been returned to this task by an earlier tool call (no invented ids) → run as the actor.
 */

export type ActorApi = ReturnType<BatchService["forActor"]>;

const Id = z.string().min(1).max(80);
const RowRef = z.object({ id: Id }).strict();

/** Agent-proposed changes use ids only (never names) and only these fields. */
const AgentAction = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("update_order_line"),
      product: RowRef,
      field: z.enum(EDITABLE_LINE_FIELDS),
      new_value: z.string().trim().min(1).max(200),
      new_status: z.literal("present").default("present"),
    })
    .strict(),
  z.object({ action: z.literal("update_retailer"), retailer: RowRef, field: z.literal("retailer_name"), new_value: z.string().trim().min(1).max(120), new_status: z.literal("present").default("present") }).strict(),
  // Phase 2 review answers: assign a line to a retailer on the document / remove a duplicate line (ids only).
  z.object({ action: z.literal("move_order_line"), product: RowRef, to_retailer: RowRef }).strict(),
  z.object({ action: z.literal("remove_order_line"), product: RowRef }).strict(),
]);

const TOOL_SCHEMAS = {
  list_documents: z.object({}).strict(),
  read_document: z.object({ batchId: Id }).strict(),
  extract_document: z.object({ batchId: Id }).strict(),
  start_manual_entry: z.object({ batchId: Id }).strict(),
  propose_change: z.object({ batchId: Id, action: AgentAction, requestId: z.string().min(8).max(120) }).strict(),
  /** A typed correction for one document, through the existing per-document command parser (proposal only). */
  run_command: z.object({ batchId: Id, text: z.string().trim().min(1).max(500), requestId: z.string().min(8).max(120) }).strict(),
  confirm_change: z.object({ batchId: Id, proposalId: Id, confirmedValue: z.string().trim().min(1).max(20).optional() }).strict(),
  reject_change: z.object({ batchId: Id, proposalId: Id }).strict(),
  approve_document: z.object({ batchId: Id, revision: z.number().int().min(0) }).strict(),
  /**
   * D-143 (document jobs on): start the document's reading as a durable job through the existing reading path
   * (limits, reservation, claim, job). Returns at once; the backend orchestrator runs the job.
   */
  start_reading: z.object({ batchId: Id }).strict(),
  /** D-143: the person's answer to the backend's placement question; the backend validates it (stale revision → refused). */
  answer_placement: z
    .object({
      batchId: Id,
      target: Id.nullable(),
      choice: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("known"), name: z.string().trim().min(1).max(120) }).strict(),
        z.object({ kind: z.literal("document"), groupId: Id }).strict(),
        z.object({ kind: z.literal("new"), name: z.string().trim().min(1).max(120).optional() }).strict(),
      ]),
      revision: z.number().int().min(0),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;
export type ToolArgs<N extends ToolName> = z.infer<(typeof TOOL_SCHEMAS)[N]>;
export const TOOL_NAMES = Object.keys(TOOL_SCHEMAS) as ToolName[];
/** Tools that can change stored data (all through existing services). */
export const MUTATING_TOOLS: ReadonlySet<ToolName> = new Set(["extract_document", "start_manual_entry", "propose_change", "run_command", "confirm_change", "reject_change", "approve_document", "start_reading", "answer_placement"]);

const RUN: { [N in ToolName]: (api: ActorApi, a: ToolArgs<N>, via: "voice" | "text_command") => Promise<unknown> } = {
  list_documents: (api) => api.list(),
  read_document: (api, a) => api.view(a.batchId),
  extract_document: (api, a) => api.runExtraction(a.batchId),
  start_manual_entry: (api, a) => api.startManualEntry(a.batchId),
  propose_change: (api, a, via) => api.previewAction(a.batchId, a.action, via, a.requestId),
  run_command: (api, a) => api.interpretCommand(a.batchId, { text: a.text, requestId: a.requestId }),
  confirm_change: (api, a) => api.confirmProposal(a.batchId, a.proposalId, { confirmedValue: a.confirmedValue }),
  reject_change: (api, a) => api.rejectProposal(a.batchId, a.proposalId),
  approve_document: (api, a) => api.confirm(a.batchId, a.revision),
  start_reading: (api, a) => api.startReading(a.batchId, { allowPaid: true }), // the agent asks "paid?" before this
  answer_placement: (api, a) => api.answerPlacement(a.batchId, { target: a.target, choice: a.choice, expectedRevision: a.revision }),
};

/** Refused before anything runs: unknown tool, bad arguments, an id this task was never given. */
export class ToolRejectedError extends ServiceError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super("TOOL_REJECTED", message, details);
  }
}

function idsUsed(name: ToolName, args: Record<string, unknown>): { batches: string[]; rows: string[]; groups: string[]; proposals: string[] } {
  const used = { batches: [] as string[], rows: [] as string[], groups: [] as string[], proposals: [] as string[] };
  if (typeof args.batchId === "string") used.batches.push(args.batchId);
  if (typeof args.proposalId === "string") used.proposals.push(args.proposalId);
  if (name === "propose_change") {
    const action = args.action as { product?: { id: string }; retailer?: { id: string }; to_retailer?: { id: string } };
    if (action.product) used.rows.push(action.product.id);
    if (action.retailer) used.groups.push(action.retailer.id);
    if (action.to_retailer) used.groups.push(action.to_retailer.id);
  }
  return used;
}

export type ToolResult = { ok: true; value: unknown } | { ok: false; code: string; message: string };

/**
 * Validates and runs one tool call. Validation failures throw ToolRejectedError (a bug or
 * tampering, never retried); service errors come back as `{ ok: false }` so the orchestrator
 * can report them per document and continue.
 */
export async function callTool(api: ActorApi, task: AgentTask, name: string, rawArgs: unknown): Promise<ToolResult> {
  if (!(TOOL_NAMES as string[]).includes(name)) throw new ToolRejectedError(`Unknown tool "${name}".`, { tool: name });
  const tool = name as ToolName;
  const parsed = TOOL_SCHEMAS[tool].safeParse(rawArgs);
  if (!parsed.success) throw new ToolRejectedError(`Invalid arguments for ${tool}.`, { tool, issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  const used = idsUsed(tool, parsed.data as Record<string, unknown>);
  for (const kind of ["batches", "rows", "groups", "proposals"] as const) {
    const unknown = used[kind].filter((id) => !task.knownIds[kind].includes(id));
    if (unknown.length) throw new ToolRejectedError(`${tool} used an id this task was never given (${kind}).`, { tool, kind });
  }
  try {
    const value = await (RUN[tool] as (api: ActorApi, a: unknown, via: "voice" | "text_command") => Promise<unknown>)(api, parsed.data, task.input.via);
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ServiceError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
}
