import { createHash } from "node:crypto";
import { buildOrderDrafts } from "./orders";
import { retailerKey } from "./retailers";
import type { Batch, DraftSource, Issue, OrderDraft, ReviewState } from "./types";
import { validateReview } from "./validation";

/**
 * Draft orders saved at validation (D-120, Phase 5 P5.1). Pure: from a document's reviewed state and the organisation's
 * retailer and product records, the exact rows the Persistence Service writes — one draft per retailer section, each
 * line with its product, and the retailer and product records to create or reuse. Nothing here writes anything.
 *
 * Rules:
 *   * A retailer section placed as `known` reuses that retailer's record; `new` (no look-alike on record) creates an
 *     `unconfirmed` record; `needs_choice` (a look-alike, or an unclear or missing name) links NO record: the draft is
 *     `needs_clarification` until a person chooses. A reader's guess never creates or merges a record.
 *   * A line whose product name is clear reuses the product record with the same name (or a confirmed alias) or creates
 *     an `unconfirmed` one; an unclear or missing product name links none (`needs_clarification`).
 *   * A draft is `ready` only when its section and every one of its lines has no blocking issue; otherwise
 *     `needs_clarification`. Lines never move between sections, so no product line can join another retailer's draft.
 *   * Ids are derived (draft: document + section; retailer and product: organisation + normalised name), so saving the
 *     same state again — a retry, a second worker — writes the same rows, never new ones.
 */

export type ReviewStateName = "needs_clarification" | "ready" | "approved";

export interface CatalogueRecord {
  id: string;
  name: string;
  nameKey: string;
  status: "unconfirmed" | "active";
}

export interface Catalogue {
  retailers: CatalogueRecord[];
  /** alias key → retailer id (confirmed by a person). */
  retailerAliases: Record<string, string>;
  products: (CatalogueRecord & { unit: string | null })[];
  productAliases: Record<string, string>;
}

export interface RecordToSave {
  id: string;
  name: string;
  nameKey: string;
  /** Create (unconfirmed) or reuse; `activate` turns unconfirmed records active on approval. */
  action: "create" | "reuse";
  unit?: string | null;
}

export interface LiveDraft extends Omit<OrderDraft, "status" | "legacyStatus" | "header" | "lines"> {
  status: "draft";
  legacyStatus: "not_entered";
  reviewState: ReviewStateName;
  retailerId: string | null;
  basedOnRevision: number;
  header: Omit<OrderDraft["header"], "partyName"> & { partyName: string | null };
  lines: LiveLine[];
}

export interface LiveLine extends Omit<OrderDraft["lines"][number], "itemName" | "qnty" | "unit"> {
  itemName: string | null;
  qnty: number | null;
  unit: string | null;
  productId: string | null;
  matchState: "matched" | "new" | "needs_clarification";
}

export interface LivePlan {
  batchId: string;
  orgId: string;
  revision: number;
  retailers: RecordToSave[];
  products: RecordToSave[];
  drafts: LiveDraft[];
  /** Approval: drafts become `approved` and the records they use become `active`. */
  approve: boolean;
}

/** Normalised product name: the same spelling rules for every reader and every save. */
export const productKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** A stable id from its parts, in UUID form (version 5 layout over SHA-256). */
export function derivedId(...parts: string[]): string {
  const h = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export const draftIdFor = (batchId: string, groupId: string) => derivedId("draft", batchId, groupId);
export const retailerIdFor = (orgId: string, key: string) => derivedId("retailer", orgId, key);
export const productIdFor = (orgId: string, key: string) => derivedId("product", orgId, key);

export function planLiveDrafts(batch: Batch, review: ReviewState, catalogue: Catalogue, ctx: { orgId: string; now: Date; source: Omit<DraftSource, "batchId" | "batchRevision" | "approvedAt">; approve?: boolean }): LivePlan {
  const at = ctx.now.toISOString();
  const issues = validateReview(review);
  const blocking = (pred: (i: Issue) => boolean) => issues.some((i) => i.severity === "blocking" && pred(i));
  const placements = new Map((review.understanding?.placements ?? []).map((p) => [p.groupId, p]));
  const retailersByKey = new Map(catalogue.retailers.map((r) => [r.nameKey, r]));
  const productsByKey = new Map(catalogue.products.map((p) => [p.nameKey, p]));
  const retailerSaves = new Map<string, RecordToSave>();
  const productSaves = new Map<string, RecordToSave>();

  const retailerFor = (groupId: string, name: string | null): string | null => {
    const placement = placements.get(groupId);
    if (!name || placement?.decision === "needs_choice") return null; // a person decides; nothing is created or linked
    const key = retailerKey(name);
    const aliased = catalogue.retailerAliases[key];
    if (aliased) return aliased;
    const known = retailersByKey.get(key);
    const id = known?.id ?? retailerIdFor(ctx.orgId, key);
    if (!retailerSaves.has(key)) retailerSaves.set(key, { id, name: name.trim().replace(/\s+/g, " "), nameKey: key, action: known ? "reuse" : "create" });
    return id;
  };
  const productFor = (name: string | null, unit: string | null): { id: string | null; state: LiveLine["matchState"] } => {
    if (!name) return { id: null, state: "needs_clarification" };
    const key = productKey(name);
    const aliased = catalogue.productAliases[key];
    if (aliased) return { id: aliased, state: "matched" };
    const known = productsByKey.get(key);
    const id = known?.id ?? productIdFor(ctx.orgId, key);
    if (!productSaves.has(key)) productSaves.set(key, { id, name: name.trim().replace(/\s+/g, " "), nameKey: key, action: known ? "reuse" : "create", unit });
    // "matched" only against a confirmed record; one still unconfirmed (first read on a document not yet approved, this
    // one included) stays "new", so a re-save never makes an unconfirmed product look confirmed.
    return { id, state: known?.status === "active" ? "matched" : "new" };
  };

  // The same header, source and line content an approval has always produced (buildOrderDrafts), but kept for every
  // state, with what is not yet clear left empty instead of refused.
  const source: DraftSource = { ...ctx.source, batchId: batch.id, batchRevision: batch.revision, approvedAt: at };
  const drafts: LiveDraft[] = review.groups.map((group) => {
    const rows = review.rows.filter((r) => r.groupId === group.id);
    const retailerId = retailerFor(group.id, group.retailerName.status === "present" ? group.retailerName.value : null);
    const groupBlocked = blocking((i) => i.groupId === group.id && !i.rowId) || placements.get(group.id)?.decision === "needs_choice" || retailerId === null;
    const lines: LiveLine[] = rows.map((row, i) => {
      const clearName = row.productName.status === "present" ? row.productName.value : null;
      const unit = row.unit.status === "present" ? row.unit.value : null;
      const product = productFor(clearName, unit);
      const rowBlocked = blocking((x) => x.rowId === row.id);
      return {
        sNo: i + 1,
        sourceRowId: row.id,
        iCode: null,
        itemName: clearName,
        qnty: row.quantity.status === "present" ? row.quantity.value : null,
        unit,
        rate: row.rate.status === "present" ? row.rate.value : null,
        scPct: null,
        dscPct: null,
        slipDiscountText: row.discountOrScheme.status === "present" ? row.discountOrScheme.value : null,
        provenance: { productName: row.productName.source, quantity: row.quantity.source, unit: row.unit.source, rate: row.rate.source, discountOrScheme: row.discountOrScheme.source },
        corrections: Object.fromEntries((["productName", "quantity", "unit", "rate", "discountOrScheme"] as const).filter((k) => row[k].original).map((k) => [k, row[k].original!])),
        productId: product.id,
        matchState: rowBlocked && product.state !== "needs_clarification" ? "needs_clarification" : product.state,
      };
    });
    const ready = !groupBlocked && !lines.some((l) => l.matchState === "needs_clarification" || l.itemName === null || l.qnty === null || l.unit === null);
    return {
      id: draftIdFor(batch.id, group.id),
      orgId: ctx.orgId,
      batchId: batch.id,
      batchRevision: batch.revision,
      basedOnRevision: batch.revision,
      retailerGroupId: group.id,
      createdAt: at,
      source,
      status: "draft",
      legacyStatus: "not_entered",
      reviewState: ctx.approve ? "approved" : ready ? "ready" : "needs_clarification",
      retailerId,
      header: { idCode: null, partyName: group.retailerName.status === "present" ? group.retailerName.value : null, voucherDate: at.slice(0, 10), billNo: null, narration: group.deliveryOrInstructions.value },
      headerCorrections: {
        ...(group.retailerName.original ? { partyName: group.retailerName.original } : {}),
        ...(group.deliveryOrInstructions.original ? { narration: group.deliveryOrInstructions.original } : {}),
      },
      lines,
    };
  });
  if (ctx.approve) {
    // Approval keeps every invariant it always had (no unassigned rows, every value present): buildOrderDrafts throws
    // otherwise, and the database refuses an approved line with a missing value.
    buildOrderDrafts(review, { batchId: batch.id, revision: batch.revision, now: ctx.now, newId: () => "check", source: ctx.source });
    if (drafts.some((d) => d.retailerId === null)) throw new Error("Invariant violated: an approved draft needs its retailer record.");
  }
  return { batchId: batch.id, orgId: ctx.orgId, revision: batch.revision, retailers: [...retailerSaves.values()], products: [...productSaves.values()], drafts, approve: ctx.approve === true };
}

/** No drafts are kept for a document that is no longer being reviewed (cancelled): only approved ones stay. */
export function clearedPlan(batch: Batch, orgId: string): LivePlan {
  return { batchId: batch.id, orgId, revision: batch.revision, retailers: [], products: [], drafts: [], approve: false };
}
