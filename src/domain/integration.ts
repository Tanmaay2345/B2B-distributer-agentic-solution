import type { ExtractionOutput } from "./extraction";
import { productNamesAlike, retailerNamesAlike } from "./names";
import { retailerKey, summariseRetailers, unplacedGroupIds } from "./retailers";
import type { Batch, DocumentUnderstanding, LineComparison, OrderDraft, ProductRow, RetailerPlacement, ReviewState } from "./types";

/**
 * Understanding an uploaded document (D-083): which retailer each section belongs to, and how each line compares with
 * that retailer's records. Pure. Nothing here changes an earlier document or order, and nothing here approves anything.
 * Only an exact (case- and space-insensitive) name is a known retailer; a look-alike is asked about, never assigned.
 */

/** One line already on record for a retailer. */
export interface EarlierLine {
  retailerKey: string;
  product: string;
  unit: string | null;
  quantity: number | null;
  rate: number | null;
  batchId: string;
  documentName: string;
  at: string;
}

/** The organisation's records a new document is compared with. */
export interface IntegrationContext {
  knownRetailers: string[];
  /** Newest first. */
  earlier: EarlierLine[];
}

const MAX_KNOWN_RETAILERS = 50;
const productKey = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** The records of every other document: draft orders and documents in review, never cancelled ones. */
export function integrationContext(orders: OrderDraft[], batches: Batch[], excludeBatchId: string): IntegrationContext {
  const others = batches.filter((b) => b.id !== excludeBatchId);
  const otherOrders = orders.filter((o) => o.batchId !== excludeBatchId);
  const earlier: EarlierLine[] = [];
  for (const o of otherOrders) {
    for (const l of o.lines) {
      earlier.push({ retailerKey: retailerKey(o.header.partyName), product: l.itemName, unit: l.unit, quantity: l.qnty, rate: l.rate, batchId: o.batchId, documentName: o.source.documentName, at: o.source.approvedAt });
    }
  }
  for (const b of others) {
    if (b.status !== "in_review" || !b.review) continue;
    const unplaced = unplacedGroupIds(b.review);
    for (const g of b.review.groups) {
      const name = g.retailerName.value;
      if (!name || unplaced.has(g.id)) continue;
      for (const r of b.review.rows.filter((x) => x.groupId === g.id)) {
        if (!r.productName.value) continue;
        earlier.push({ retailerKey: retailerKey(name), product: r.productName.value, unit: r.unit.value, quantity: r.quantity.value, rate: r.rate.value, batchId: b.id, documentName: b.document.originalName, at: b.createdAt });
      }
    }
  }
  earlier.sort((a, b) => b.at.localeCompare(a.at));
  return { knownRetailers: summariseRetailers(otherOrders, others).map((r) => r.name), earlier };
}

function place(groupId: string, field: ReviewState["groups"][number]["retailerName"], known: string[]): RetailerPlacement {
  const alike = (name: string) => known.filter((k) => retailerNamesAlike(name, k));
  if (field.status === "present" && field.value) {
    const name = field.value;
    if (known.some((k) => retailerKey(k) === retailerKey(name))) return { groupId, decision: "known", reason: null, candidates: [], answered: false };
    const candidates = alike(name);
    if (candidates.length === 0) return { groupId, decision: "new", reason: null, candidates: [], answered: false };
    return { groupId, decision: "needs_choice", reason: "similar", candidates, answered: false };
  }
  return { groupId, decision: "needs_choice", reason: field.status === "unclear" ? "unclear" : "missing", candidates: field.raw ? alike(field.raw) : [], answered: false };
}

/** How one line compares with what this retailer already has on record. */
export function compareLine(row: ProductRow, lines: EarlierLine[]): LineComparison | null {
  const product = row.productName.value;
  if (!product) return null;
  const match = lines.find((l) => productKey(l.product) === productKey(product) && productKey(l.unit ?? "") === productKey(row.unit.value ?? ""));
  if (match) {
    const change = (before: number | null, after: number | null) => (before !== null && after !== null && before !== after ? { before, after } : null);
    const quantity = change(match.quantity, row.quantity.value);
    const rate = change(match.rate, row.rate.value);
    return quantity || rate ? { kind: "differs", documentName: match.documentName, quantity, rate } : { kind: "same", documentName: match.documentName };
  }
  // The same name in another unit is another line, not a look-alike.
  const look = lines.find((l) => productKey(l.product) !== productKey(product) && productNamesAlike(product, l.product));
  return look ? { kind: "similar", name: look.product } : { kind: "new" };
}

const signature = (retailer: string, product: string, unit: string | null, quantity: number | null, rate: number | null) =>
  [retailerKey(retailer), productKey(product), productKey(unit ?? ""), quantity, rate].join("|");

/** An earlier document holding exactly these retailers and lines: a second photo of one paper has a different file hash. */
function findTwin(review: ReviewState, earlier: EarlierLine[]): DocumentUnderstanding["duplicateOf"] {
  const mine = new Set<string>();
  for (const g of review.groups) {
    for (const r of review.rows.filter((x) => x.groupId === g.id)) {
      if (g.retailerName.value && r.productName.value) mine.add(signature(g.retailerName.value, r.productName.value, r.unit.value, r.quantity.value, r.rate.value));
    }
  }
  if (mine.size === 0 || review.rows.some((r) => r.groupId === null)) return null;
  const byDocument = new Map<string, { documentName: string; lines: Set<string> }>();
  for (const l of earlier) {
    const doc = byDocument.get(l.batchId) ?? { documentName: l.documentName, lines: new Set<string>() };
    doc.lines.add([l.retailerKey, productKey(l.product), productKey(l.unit ?? ""), l.quantity, l.rate].join("|"));
    byDocument.set(l.batchId, doc);
  }
  for (const [batchId, doc] of byDocument) {
    if (doc.lines.size === mine.size && [...mine].every((s) => doc.lines.has(s))) return { batchId, documentName: doc.documentName };
  }
  return null;
}

/** Lines of placed retailers are compared with that retailer's records; a brand-new retailer's lines are all new. */
function compareGroup(review: ReviewState, groupId: string, context: IntegrationContext): Record<string, LineComparison> {
  const name = review.groups.find((g) => g.id === groupId)?.retailerName.value;
  if (!name) return {};
  const lines = context.earlier.filter((l) => l.retailerKey === retailerKey(name));
  const result: Record<string, LineComparison> = {};
  for (const row of review.rows.filter((r) => r.groupId === groupId)) {
    const c = compareLine(row, lines);
    if (c) result[row.id] = c;
  }
  return result;
}

/** Adds what was understood to a freshly read document. The values read are not touched. */
export function understandDocument(review: ReviewState, output: ExtractionOutput, context: IntegrationContext): ReviewState {
  const placements = review.groups.map((g) => place(g.id, g.retailerName, context.knownRetailers));
  const comparisons: Record<string, LineComparison> = {};
  for (const p of placements) if (p.decision !== "needs_choice") Object.assign(comparisons, compareGroup(review, p.groupId, context));
  return {
    ...review,
    understanding: {
      documentType: output.document_type ?? null,
      documentDate: output.document_date?.status === "present" ? output.document_date.value : null,
      placements,
      comparisons,
      knownRetailers: context.knownRetailers.slice(0, MAX_KNOWN_RETAILERS),
      duplicateOf: findTwin(review, context.earlier),
    },
  };
}

/** After a question is answered: the lines of that retailer are compared under the name now confirmed. */
export function compareAfterAnswer(review: ReviewState, groupId: string, context: IntegrationContext): ReviewState {
  if (!review.understanding) return review;
  return { ...review, understanding: { ...review.understanding, comparisons: { ...review.understanding.comparisons, ...compareGroup(review, groupId, context) } } };
}

/** An answer to a question about where part of a document belongs. */
export type PlacementChoice = { kind: "known"; name: string } | { kind: "document"; groupId: string } | { kind: "new"; name?: string };

/** One clear question. `target` is the retailer section asked about, or null for lines tied to no retailer. */
export interface PlacementQuestion {
  target: string | null;
  text: string;
  options: { label: string; choice: PlacementChoice }[];
  /** The store may have to be named, because it cannot be chosen from what is known. */
  askName: boolean;
}

const quoted = (s: string) => `“${s}”`;
const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** The next thing only a person can answer, one at a time; null when every part of the document has its retailer. */
export function nextQuestion(review: ReviewState | null): PlacementQuestion | null {
  const u = review?.understanding;
  if (!review || !u) return null;
  const unplaced = unplacedGroupIds(review);
  for (const p of u.placements) {
    if (!unplaced.has(p.groupId)) continue;
    const field = review.groups.find((g) => g.id === p.groupId)!.retailerName;
    const count = lines(review.rows.filter((r) => r.groupId === p.groupId).length);
    if (p.reason === "similar") {
      const read = field.value ?? "";
      const [only] = p.candidates;
      return {
        target: p.groupId,
        text: p.candidates.length === 1 ? `Is ${quoted(read)} the same store as ${quoted(only)}? It has ${count} on this document.` : `Which store is ${quoted(read)}? It has ${count} on this document.`,
        options: [
          ...p.candidates.map((name) => ({ label: p.candidates.length === 1 ? `Yes, ${name}` : name, choice: { kind: "known" as const, name } })),
          { label: p.candidates.length === 1 ? "No, it's a different store" : `None, keep ${quoted(read)} as a new store`, choice: { kind: "new" as const } },
        ],
        askName: false,
      };
    }
    const shown = p.candidates.length ? p.candidates : u.knownRetailers;
    return {
      target: p.groupId,
      text: p.reason === "unclear" ? `I couldn't read this retailer's name clearly${field.raw ? ` (it looks like ${quoted(field.raw)})` : ""}. Which store has these ${count}?` : `This document doesn't name a retailer for ${count}. Which store is it?`,
      options: shown.map((name) => ({ label: name, choice: { kind: "known", name } })),
      askName: true,
    };
  }
  const loose = review.rows.filter((r) => r.groupId === null);
  if (loose.length === 0) return null;
  const onDocument = review.groups.filter((g) => g.retailerName.value && !unplaced.has(g.id));
  const onDocumentKeys = new Set(onDocument.map((g) => retailerKey(g.retailerName.value!)));
  const names = loose.map((r) => r.productName.value ?? r.productName.raw ?? "an unnamed product").join(", ");
  return {
    target: null,
    text: `Which store ${loose.length === 1 ? "does this line" : `do these ${loose.length} lines`} belong to? ${names}`,
    options: [
      ...onDocument.map((g) => ({ label: g.retailerName.value!, choice: { kind: "document" as const, groupId: g.id } })),
      ...u.knownRetailers.filter((n) => !onDocumentKeys.has(retailerKey(n))).map((name) => ({ label: name, choice: { kind: "known" as const, name } })),
    ],
    askName: true,
  };
}

const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
const TYPE_TEXT: Record<string, string> = { order: "an order document", invoice: "an invoice", delivery_note: "a delivery note" };

/** The retailers of this document that are settled, as named on it. */
export function placedRetailers(review: ReviewState): { key: string; name: string }[] {
  const unplaced = unplacedGroupIds(review);
  const seen = new Map<string, string>();
  for (const g of review.groups) if (g.retailerName.value && !unplaced.has(g.id)) seen.set(retailerKey(g.retailerName.value), g.retailerName.value);
  return [...seen].map(([key, name]) => ({ key, name }));
}

/** What was found, naming only what the document really has. */
function foundText(review: ReviewState): string {
  const has = (f: (r: ProductRow) => boolean) => review.rows.some(f);
  const parts = [
    has((r) => r.productName.status === "present") && "products",
    has((r) => r.quantity.status === "present") && "quantities",
    has((r) => r.rate.status === "present") && "pricing",
    has((r) => r.discountOrScheme.status === "present") && "discounts",
    review.groups.some((g) => g.deliveryOrInstructions.status === "present") && "delivery",
  ].filter((p): p is string => Boolean(p));
  return parts.length ? `I've identified the ${list(parts)} information.` : "I couldn't find product details on it.";
}

/** What the assistant says after reading, built from what was stored (no model writes this). */
export function understoodMessage(review: ReviewState): string {
  const u = review.understanding;
  const kind = TYPE_TEXT[u?.documentType ?? ""] ?? "a sales document";
  const date = u?.documentDate ? ` dated ${u.documentDate}` : "";
  const placed = placedRetailers(review).map((r) => r.name);
  const open = unplacedGroupIds(review).size > 0 || review.rows.some((r) => r.groupId === null);
  const whose = placed.length === 1 ? placed[0] : `${placed.length} retailers: ${list(placed)}`;
  const start = `I've analysed your document. This appears to be ${kind}${date}`;
  if (placed.length === 0) return `${start}, but I'm not sure which retailer it belongs to. ${foundText(review)} I'll organise what I can and ask you one question.`;
  const end = open ? `I'll organise what I can and ask you about the rest.` : `I'll now organise this information in ${placed.length === 1 ? `${placed[0]}'s dashboard` : "their dashboards"}.`;
  return `${start} for ${whose}. ${foundText(review)} ${end}`;
}

/** The closing line. It says Done only when every part of the document has its retailer. */
export function doneMessage(review: ReviewState): string {
  const placed = placedRetailers(review).map((r) => r.name);
  if (unplacedGroupIds(review).size > 0 || review.rows.some((r) => r.groupId === null)) {
    return placed.length ? `I've organised what I could in ${list(placed)}'s dashboard${placed.length === 1 ? "" : "s"}. I need one answer to finish.` : "I've saved what I read, but I need one answer before it can go to a retailer's dashboard.";
  }
  if (placed.length === 0) return "I've saved what I read. There is nothing to place in a retailer's dashboard yet.";
  return `Done! I've organised the information from your document in ${placed.length === 1 ? `${placed[0]}'s dashboard` : `the dashboards of ${list(placed)}`}.`;
}

/** What the document added, by kind; every count comes from what was stored. */
export function integrationCounts(review: ReviewState) {
  const all = Object.values(review.understanding?.comparisons ?? {});
  const count = (k: LineComparison["kind"]) => all.filter((c) => c.kind === k).length;
  return { added: count("new"), changed: count("differs"), same: count("same"), similar: count("similar"), newRetailers: (review.understanding?.placements ?? []).filter((p) => isNewRetailer(review, p)).length };
}

/**
 * A retailer the document adds: read as new, or asked about and answered with a name that is none of the look-alikes
 * on record ("No, it's a different store"). Answering "Yes, <name on record>" renames the section to that name, so it
 * is not counted (found in Production E2E 2026-11-15: an answered "different store" was left out of the count).
 */
function isNewRetailer(review: ReviewState, p: RetailerPlacement): boolean {
  if (p.decision === "new") return true;
  if (p.decision !== "needs_choice" || !p.answered) return false;
  const name = review.groups.find((g) => g.id === p.groupId)?.retailerName.value;
  return Boolean(name) && !p.candidates.some((c) => retailerKey(c) === retailerKey(name!));
}
