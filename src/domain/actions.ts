import { z } from "zod";
import { KNOWN_UNITS, normaliseUnit, parsePlainNumber } from "./fields";
import { applyReviewOp, describeConfirmation, MAX_QUANTITY, MAX_RATE, ReviewOpError, type AnyOp, type ReviewOp } from "./review";
import type { ChangeVia, FieldSnapshot, GroupFieldKey, ProductRow, RetailerGroup, ReviewState, RowFieldKey } from "./types";
import { suggestByVariant } from "./spoken-variants";

/**
 * Shared action layer (D-021). Manual edits and voice commands are both expressed
 * as structured actions from this allowlist. Nothing here performs I/O: actions are
 * validated, their targets resolved deterministically, and a dry-run preview is built.
 * Only the service applies a confirmed plan, through the review-op allowlist.
 */

// ---------------------------------------------------------------------------
// Allowlist and schema

/** A target is either an exact id (manual UI) or a spoken/typed name (voice). */
const Ref = z.union([z.string().trim().min(1).max(120), z.object({ id: z.string().min(1).max(80) }).strict()]);
export type Ref = z.infer<typeof Ref>;

/** The only line fields an action may change. */
export const EDITABLE_LINE_FIELDS = ["product_name", "quantity", "unit", "selling_rate", "discount_or_scheme"] as const;
/** The only retailer fields an action may change. */
export const EDITABLE_RETAILER_FIELDS = ["retailer_name", "delivery_instructions"] as const;

const NewValue = z.union([z.string().trim().max(200), z.number().finite()]).nullable();
const NewStatus = z.enum(["present", "missing", "not_applicable"]).default("present");

export const ActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("update_order_line"),
      retailer: Ref.optional(),
      product: Ref,
      field: z.enum(EDITABLE_LINE_FIELDS),
      new_value: NewValue,
      new_status: NewStatus,
    })
    .strict(),
  z.object({ action: z.literal("move_order_line"), retailer: Ref.optional(), product: Ref, to_retailer: Ref }).strict(),
  z.object({ action: z.literal("remove_order_line"), retailer: Ref.optional(), product: Ref }).strict(),
  z
    .object({
      action: z.literal("add_order_line"),
      retailer: Ref,
      product_name: z.string().trim().min(1).max(200),
      quantity: z.union([z.string().trim().min(1).max(20), z.number().finite()]),
      unit: z.string().trim().min(1).max(30),
    })
    .strict(),
  z
    .object({
      action: z.literal("update_retailer"),
      retailer: Ref,
      field: z.enum(EDITABLE_RETAILER_FIELDS),
      new_value: NewValue,
      new_status: NewStatus,
    })
    .strict(),
  z.object({ action: z.literal("revert_change"), audit_event_id: z.string().min(1).max(80) }).strict(),
]);
export type Action = z.infer<typeof ActionSchema>;
/** Actions that operate on review data directly (revert is planned by the service from the audit trail). */
export type DataAction = Exclude<Action, { action: "revert_change" }>;

/** Changes the employee must explicitly confirm even when entered manually. */
const SIGNIFICANT_ACTIONS = new Set<Action["action"]>(["move_order_line", "remove_order_line", "revert_change"]);

export { MAX_QUANTITY, MAX_RATE } from "./review";

const LINE_FIELD_TO_KEY: Record<(typeof EDITABLE_LINE_FIELDS)[number], RowFieldKey> = {
  product_name: "productName",
  quantity: "quantity",
  unit: "unit",
  selling_rate: "rate",
  discount_or_scheme: "discountOrScheme",
};
const RETAILER_FIELD_TO_KEY: Record<(typeof EDITABLE_RETAILER_FIELDS)[number], GroupFieldKey> = {
  retailer_name: "retailerName",
  delivery_instructions: "deliveryOrInstructions",
};

// ---------------------------------------------------------------------------
// Proposals and transcriptions (persisted by the service)

export interface PreviewChange {
  target: { kind: "group" | "row"; id: string; field?: string };
  label: string;
  before: FieldSnapshot | string | null;
  after: FieldSnapshot | string | null;
  /** A moved line: the retailers it leaves and joins, by id (null = unassigned). Absent on proposals stored before D-093. */
  moved?: { fromGroupId: string | null; toGroupId: string | null };
}

export interface Proposal {
  id: string;
  orgId: string;
  batchId: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  via: ChangeVia;
  status: "pending" | "applied" | "rejected" | "expired" | "superseded";
  /** Batch revision the preview was computed against; confirming a newer revision is refused. */
  baseRevision: number;
  /** What was requested: a structured action, or a direct manual op that needs confirmation (destructive). */
  action: Action | { action: "manual_op"; op: ReviewOp };
  ops: AnyOp[];
  /** `question`/`confirmLabel`: what the confirmation shows, worded as a request (never past tense). */
  preview: { summary: string; question: string; confirmLabel: string; changes: PreviewChange[] };
  requiresConfirmation: boolean;
  /**
   * Spoken/typed quantity or rate changes: the employee must confirm this exact value
   * (sent back on confirm) or correct it; a bare "Apply" is refused (D-033). Absent on
   * manual changes and on proposals stored before v1.11.
   */
  valueCheck?: {
    field: "quantity" | "rate";
    value: string;
    before: string | null;
    /** The number may have been misheard (interpreter warnings): the employee must type it, not just accept it. */
    mustRetype?: boolean;
    /** Spoken numbers that sound alike ("34" / "30", "fourteen" / "forty"): asked about, never chosen (D-068). */
    alternatives?: string[];
  } | null;
  reasons: string[];
  transcriptionId: string | null;
  transcript: string | null;
  requestId: string | null;
  /** Hash of the request payload, to detect an idempotency key reused for a different request (P-018). */
  requestFingerprint: string | null;
  appliedRevision: number | null;
  decidedAt: string | null;
  decidedBy: string | null;
}

/**
 * An instruction that needs one more answer before it can become a proposal
 * (OPEN-Q44). The understood action is kept on the server; the employee only
 * picks one of `candidates`, which fills `slot`. Resolving it re-runs the same
 * validation and creates a proposal (still needing confirmation) or a follow-up
 * clarification. It never changes review data by itself.
 */
export interface Clarification {
  id: string;
  orgId: string;
  batchId: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  via: ChangeVia;
  status: "pending" | "resolved" | "cancelled" | "expired" | "superseded";
  /** Batch revision the candidates were computed against; answering after a change is refused. */
  baseRevision: number;
  action: DataAction;
  slot: "retailer" | "product" | "to_retailer";
  query: string;
  candidates: Candidate[];
  message: string;
  /** Plain-language description of what was understood (deterministic, from `action`). */
  understood: string;
  transcript: string | null;
  transcriptionId: string | null;
  /** The chosen candidate and what it led to, so a retried answer returns the same result. */
  resolution: { candidateId: string; proposalId: string | null; clarificationId: string | null } | null;
  decidedAt: string | null;
}

export interface Transcription {
  id: string;
  /** SHA-256 of the audio, to detect a requestId reused for a different recording (P-018). The audio itself is not stored. */
  audioSha256: string;
  orgId: string;
  createdBy: string;
  createdAt: string;
  provider: string;
  language: string;
  transcript: string;
  providerRequestId: string | null;
  requestId: string | null;
}

// ---------------------------------------------------------------------------
// Target resolution (deterministic; never guesses between candidates)

const GENERIC_WORDS = new Set(["store", "stores", "general", "kirana", "shop", "mart", "the", "of", "and", "brothers", "traders", "provision"]);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^a-z0-9ऀ-ॿ]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}
const norm = (s: string) => tokens(s).join(" ");
const core = (t: string[]) => {
  const c = t.filter((w) => !GENERIC_WORDS.has(w));
  return c.length ? c : t;
};

export interface Candidate {
  id: string;
  label: string;
}

export type Resolution =
  | { kind: "resolved"; id: string; label: string; exact: boolean }
  | { kind: "ambiguous"; candidates: Candidate[] }
  | { kind: "not_found" };

const EXACT = 2;

/**
 * Scores how well a spoken name matches a stored one: EXACT for identical names,
 * otherwise the share of the spoken (non-generic) words found in the stored name (0–1).
 */
function score(query: string, name: string): number {
  if (norm(query) === norm(name)) return EXACT;
  const q = core(tokens(query));
  const n = new Set(core(tokens(name)));
  return q.filter((w) => n.has(w)).length / q.length;
}

/** A partial match needs at least half of the spoken words; ties are never broken by guessing. */
function resolveByName(query: string, items: Candidate[], minShare = 0.5): Resolution {
  const scored = items.map((c) => ({ c, s: score(query, c.label) })).filter((x) => x.s >= minShare);
  if (scored.length === 0) return { kind: "not_found" };
  const best = Math.max(...scored.map((x) => x.s));
  const top = scored.filter((x) => x.s === best);
  if (top.length > 1) return { kind: "ambiguous", candidates: top.map((x) => x.c) };
  return { kind: "resolved", id: top[0].c.id, label: top[0].c.label, exact: best === EXACT };
}

const groupLabel = (g: RetailerGroup) => g.retailerName.value ?? g.retailerName.raw ?? "(unnamed retailer)";
const rowLabel = (r: ProductRow) => r.productName.value ?? r.productName.raw ?? "(unnamed product)";

export function resolveRetailer(state: ReviewState, ref: Ref): Resolution {
  const items = state.groups.map((g) => ({ id: g.id, label: groupLabel(g) }));
  if (typeof ref !== "string") {
    const hit = items.find((i) => i.id === ref.id);
    return hit ? { kind: "resolved", id: hit.id, label: hit.label, exact: true } : { kind: "not_found" };
  }
  return resolveByName(ref, items);
}

export function resolveLine(state: ReviewState, product: Ref, retailerId: string | null): Resolution {
  const rows = state.rows.filter((r) => retailerId === null || r.groupId === retailerId);
  const items = rows.map((r) => ({ id: r.id, label: rowLabel(r) }));
  if (typeof product !== "string") {
    const hit = items.find((i) => i.id === product.id);
    return hit ? { kind: "resolved", id: hit.id, label: hit.label, exact: true } : { kind: "not_found" };
  }
  const res = resolveByName(product, items);
  if (res.kind !== "ambiguous" || retailerId !== null) return res;
  // Same product under several retailers: say which retailer each candidate belongs to.
  return {
    kind: "ambiguous",
    candidates: res.candidates.map((c) => {
      const row = state.rows.find((r) => r.id === c.id)!;
      const g = state.groups.find((x) => x.id === row.groupId);
      return { id: c.id, label: `${c.label} — ${g ? groupLabel(g) : "unassigned"}` };
    }),
  };
}

// ---------------------------------------------------------------------------
// Planning

export type PlanResult =
  | {
      kind: "plan";
      ops: ReviewOp[];
      preview: { summary: string; question: string; confirmLabel: string; changes: PreviewChange[] };
      requiresConfirmation: boolean;
      reasons: string[];
    }
  | {
      kind: "clarification_required";
      slot: "retailer" | "product" | "to_retailer";
      query: string;
      reason: "ambiguous" | "not_found";
      candidates: Candidate[];
      message: string;
      /** Not found, but a known misheard spelling points to these lines: offered for the person to choose (D-051). */
      suggested?: boolean;
    }
  | { kind: "invalid"; fieldErrors: Record<string, string>; message: string };

const invalid = (field: string, message: string): PlanResult => ({ kind: "invalid", fieldErrors: { [field]: message }, message });

function clarify(slot: "retailer" | "product" | "to_retailer", ref: Ref, res: Resolution): PlanResult {
  const query = typeof ref === "string" ? ref : ref.id;
  const what = slot === "product" ? "product" : "retailer";
  if (res.kind === "ambiguous") {
    return {
      kind: "clarification_required",
      slot,
      query,
      reason: "ambiguous",
      candidates: res.candidates,
      message: `"${query}" matches more than one ${what}. Which one did you mean?`,
    };
  }
  return {
    kind: "clarification_required",
    slot,
    query,
    reason: "not_found",
    candidates: [],
    message: `No ${what} matching "${query}" was found on this document.`,
  };
}

/** Validates a new value for a line field and returns the string the review op expects. */
function checkLineValue(field: RowFieldKey, status: string, value: string | number | null, via: ChangeVia): { ok: true; value: string | null } | { ok: false; message: string } {
  if (status !== "present") {
    if (field === "productName" || field === "quantity" || field === "unit") {
      return { ok: false, message: `${field === "productName" ? "Product name" : field === "quantity" ? "Quantity" : "Unit"} is required and cannot be set to ${status.replace("_", " ")}. Remove the line instead.` };
    }
    return { ok: true, value: null };
  }
  if (value === null || String(value).trim() === "") return { ok: false, message: "A value is required." };
  const text = String(value).trim();
  if (field === "quantity" || field === "rate") {
    const n = typeof value === "number" ? value : parsePlainNumber(text);
    if (n === null || !Number.isFinite(n)) return { ok: false, message: `${field === "quantity" ? "Quantity" : "Rate"} must be a plain number.` };
    if (n <= 0) return { ok: false, message: `${field === "quantity" ? "Quantity" : "Rate"} must be greater than zero.` };
    if (field === "quantity" && n > MAX_QUANTITY) return { ok: false, message: `Quantity ${n} is above the allowed maximum of ${MAX_QUANTITY}.` };
    if (field === "rate" && n > MAX_RATE) return { ok: false, message: `Rate ${n} is above the allowed maximum.` };
    return { ok: true, value: String(n) };
  }
  if (field === "unit" && (via === "voice" || via === "text_command") && normaliseUnit(text) === null) {
    return { ok: false, message: `Unit "${text}" is not recognised. Use one of: ${KNOWN_UNITS.join(", ")}.` };
  }
  return { ok: true, value: text };
}

/**
 * Turns a validated action into review ops plus a dry-run preview.
 * Ambiguous or unknown targets yield `clarification_required` and no ops.
 */
export function planAction(state: ReviewState, action: DataAction, via: ChangeVia, newId: () => string): PlanResult {
  const reasons: string[] = [];
  const natural = via === "voice" || via === "text_command";
  if (natural) reasons.push("Spoken or typed commands are always confirmed before they change data.");
  if (SIGNIFICANT_ACTIONS.has(action.action)) reasons.push("This change removes or moves order data.");

  const retailerOf = (ref: Ref | undefined, slot: "retailer" | "to_retailer"): { id: string | null } | PlanResult => {
    if (ref === undefined) return { id: null };
    const res = resolveRetailer(state, ref);
    if (res.kind !== "resolved") return clarify(slot, ref, res);
    if (!res.exact) reasons.push(`"${ref as string}" was matched to retailer "${res.label}".`);
    return { id: res.id };
  };
  const lineOf = (product: Ref, retailerId: string | null): { id: string } | PlanResult => {
    const res = resolveLine(state, product, retailerId);
    if (res.kind === "not_found" && retailerId !== null && typeof product === "string") {
      // Say where it is instead of a bare "not found" when it exists under another retailer.
      const g = state.groups.find((x) => x.id === retailerId)!;
      const elsewhere = resolveLine(state, product, null);
      const plan = clarify("product", product, res);
      if (plan.kind === "clarification_required") {
        plan.message =
          elsewhere.kind === "not_found"
            ? `No product matching "${product}" was found for ${groupLabel(g)}.`
            : `"${product}" is not on the order for ${groupLabel(g)}. Which line did you mean?`;
        // A known misheard spelling ("kalgat" for Colgate): offer that retailer's matching lines to CHOOSE from.
        const suggestions = elsewhere.kind === "not_found" ? suggestByVariant(product, state.rows.filter((r) => r.groupId === retailerId).map((r) => ({ id: r.id, name: rowLabel(r) }))) : [];
        if (suggestions.length) {
          plan.candidates = suggestions.map((s) => ({ id: s.id, label: s.name }));
          plan.suggested = true;
          plan.message = `No product named "${product}" was found for ${groupLabel(g)}. Did you mean ${suggestions.map((s) => `"${s.name}"`).join(" or ")}? Choose it to continue; nothing is changed until you confirm.`;
        }
        if (elsewhere.kind === "resolved") {
          const owner = state.groups.find((x) => x.id === state.rows.find((r) => r.id === elsewhere.id)!.groupId);
          plan.candidates = [{ id: elsewhere.id, label: `${elsewhere.label} — ${owner ? groupLabel(owner) : "unassigned"}` }];
        }
        if (elsewhere.kind === "ambiguous") plan.candidates = elsewhere.candidates;
      }
      return plan;
    }
    if (res.kind !== "resolved") return clarify("product", product, res);
    if (!res.exact) reasons.push(`"${product as string}" was matched to product "${res.label}".`);
    return { id: res.id };
  };
  const isPlan = (x: unknown): x is PlanResult => typeof x === "object" && x !== null && "kind" in x;

  let ops: ReviewOp[];
  switch (action.action) {
    case "update_order_line": {
      const r = retailerOf(action.retailer, "retailer");
      if (isPlan(r)) return r;
      const line = lineOf(action.product, r.id);
      if (isPlan(line)) return line;
      const key = LINE_FIELD_TO_KEY[action.field];
      const v = checkLineValue(key, action.new_status, action.new_value, via);
      if (!v.ok) return invalid("new_value", v.message);
      ops = [{ op: "set_row_field", rowId: line.id, field: key, status: action.new_status, value: v.value }];
      break;
    }
    case "move_order_line": {
      const r = retailerOf(action.retailer, "retailer");
      if (isPlan(r)) return r;
      const line = lineOf(action.product, r.id);
      if (isPlan(line)) return line;
      const to = retailerOf(action.to_retailer, "to_retailer");
      if (isPlan(to)) return to;
      if (state.rows.find((x) => x.id === line.id)!.groupId === to.id) return invalid("to_retailer", "The line already belongs to that retailer.");
      ops = [{ op: "move_row", rowId: line.id, toGroupId: to.id }];
      break;
    }
    case "remove_order_line": {
      const r = retailerOf(action.retailer, "retailer");
      if (isPlan(r)) return r;
      const line = lineOf(action.product, r.id);
      if (isPlan(line)) return line;
      ops = [{ op: "delete_row", rowId: line.id }];
      break;
    }
    case "add_order_line": {
      const r = retailerOf(action.retailer, "retailer");
      if (isPlan(r)) return r;
      const q = checkLineValue("quantity", "present", action.quantity, via);
      if (!q.ok) return invalid("quantity", q.message);
      const u = checkLineValue("unit", "present", action.unit, via);
      if (!u.ok) return invalid("unit", u.message);
      ops = [{ op: "add_row", groupId: r.id, values: { productName: action.product_name, quantity: q.value!, unit: u.value! } }];
      break;
    }
    case "update_retailer": {
      const r = retailerOf(action.retailer, "retailer");
      if (isPlan(r) || r.id === null) return isPlan(r) ? r : invalid("retailer", "A retailer is required.");
      const key = RETAILER_FIELD_TO_KEY[action.field];
      if (key === "retailerName" && action.new_status !== "present") return invalid("new_value", "A retailer name is required.");
      if (action.new_status === "present" && (action.new_value === null || String(action.new_value).trim() === "")) return invalid("new_value", "A value is required.");
      if (key === "retailerName") reasons.push("Renaming a retailer changes which customer the order is for.");
      ops = [{ op: "set_group_field", groupId: r.id, field: key, status: action.new_status, value: action.new_value === null ? null : String(action.new_value) }];
      break;
    }
  }

  // Dry run on a copy: catches anything the review rules reject before a proposal exists.
  let draft = state;
  const changes: PreviewChange[] = [];
  const summaries: string[] = [];
  try {
    for (const op of ops) {
      const before = draft;
      const result = applyReviewOp(draft, op, newId);
      draft = result.state;
      summaries.push(result.summary);
      changes.push(describeChange(before, result.state, op, result.change));
    }
  } catch (error) {
    if (error instanceof ReviewOpError) return invalid("new_value", error.message);
    throw error;
  }
  return {
    kind: "plan",
    ops,
    preview: { summary: summaries.join("; "), ...describeConfirmation(state, ops[0]), changes },
    requiresConfirmation: reasons.length > 0,
    reasons,
  };
}

function describeChange(before: ReviewState, after: ReviewState, op: ReviewOp, change?: { targetId: string; field: string; before: FieldSnapshot; after: FieldSnapshot }): PreviewChange {
  const rowName = (s: ReviewState, id: string) => {
    const r = s.rows.find((x) => x.id === id);
    return r ? rowLabel(r) : "(line)";
  };
  const groupName = (s: ReviewState, id: string | null) => {
    if (id === null) return "unassigned";
    const g = s.groups.find((x) => x.id === id);
    return g ? groupLabel(g) : "(retailer)";
  };
  switch (op.op) {
    case "set_row_field":
      return { target: { kind: "row", id: op.rowId, field: op.field }, label: `${rowName(before, op.rowId)} — ${op.field}`, before: change?.before ?? null, after: change?.after ?? null };
    case "set_group_field":
      return { target: { kind: "group", id: op.groupId, field: op.field }, label: `${groupName(before, op.groupId)} — ${op.field}`, before: change?.before ?? null, after: change?.after ?? null };
    case "move_row": {
      const row = before.rows.find((r) => r.id === op.rowId)!;
      return { target: { kind: "row", id: op.rowId }, label: `${rowLabel(row)} — retailer`, before: groupName(before, row.groupId), after: groupName(after, op.toGroupId), moved: { fromGroupId: row.groupId, toGroupId: op.toGroupId } };
    }
    case "delete_row":
      return { target: { kind: "row", id: op.rowId }, label: `${rowName(before, op.rowId)} — line`, before: "present", after: "removed" };
    case "add_row": {
      const added = after.rows[after.rows.length - 1];
      return { target: { kind: "row", id: added.id }, label: `New line for ${groupName(after, op.groupId)}`, before: null, after: `${rowLabel(added)} × ${added.quantity.value ?? "?"} ${added.unit.value ?? ""}`.trim() };
    }
    default:
      return { target: { kind: "group", id: "" }, label: op.op, before: null, after: null };
  }
}

// ---------------------------------------------------------------------------
// Describing an action (for clarifications: "what I understood")

const LINE_FIELD_LABEL: Record<(typeof EDITABLE_LINE_FIELDS)[number], string> = {
  product_name: "product name",
  quantity: "quantity",
  unit: "unit",
  selling_rate: "selling rate",
  discount_or_scheme: "discount / scheme",
};
const RETAILER_FIELD_LABEL: Record<(typeof EDITABLE_RETAILER_FIELDS)[number], string> = {
  retailer_name: "retailer name",
  delivery_instructions: "delivery / instructions",
};

/**
 * Plain-language, deterministic description of a structured action. Names typed by
 * the employee are quoted as typed; already-chosen targets ({ id }) are named from
 * the current review data.
 */
export function describeAction(action: DataAction, state: ReviewState): string {
  const retailer = (ref: Ref) => {
    if (typeof ref === "string") return `“${ref}”`;
    const g = state.groups.find((x) => x.id === ref.id);
    return g ? `“${groupLabel(g)}”` : "the chosen retailer";
  };
  const product = (ref: Ref) => {
    if (typeof ref === "string") return `“${ref}”`;
    const r = state.rows.find((x) => x.id === ref.id);
    return r ? `“${rowLabel(r)}”` : "the chosen line";
  };
  const at = (ref: Ref | undefined) => (ref === undefined ? "" : ` for ${retailer(ref)}`);
  const to = (status: string, value: string | number | null) => (status === "present" ? `“${value ?? ""}”` : status.replace("_", " "));
  switch (action.action) {
    case "update_order_line":
      return `Change the ${LINE_FIELD_LABEL[action.field]} of ${product(action.product)}${at(action.retailer)} to ${to(action.new_status, action.new_value)}`;
    case "move_order_line":
      return `Move ${product(action.product)}${action.retailer === undefined ? "" : ` from ${retailer(action.retailer)}`} to ${retailer(action.to_retailer)}`;
    case "remove_order_line":
      return `Remove ${product(action.product)}${at(action.retailer)}`;
    case "add_order_line":
      return `Add ${action.quantity} ${action.unit} “${action.product_name}”${at(action.retailer)}`;
    case "update_retailer":
      return `Change the ${RETAILER_FIELD_LABEL[action.field]} of ${retailer(action.retailer)} to ${to(action.new_status, action.new_value)}`;
  }
}

/** The same action with the clarified slot filled by the chosen candidate's id. */
export function withChosenTarget(action: DataAction, slot: Clarification["slot"], id: string): DataAction {
  const ref = { id };
  if (slot === "product" && "product" in action) return { ...action, product: ref } as DataAction;
  if (slot === "to_retailer" && action.action === "move_order_line") return { ...action, to_retailer: ref };
  if (slot === "retailer" && "retailer" in action) return { ...action, retailer: ref } as DataAction;
  throw new Error(`Slot "${slot}" does not exist on action "${action.action}"`);
}
