import type { Batch, OrderDraft, ReviewState } from "./types";

/**
 * Retailers as they appear in this organisation's own records (D-062). There is no retailer
 * master data (no table, no Diamond party list): a retailer is a name on an approved draft order
 * or on a document still in review. Names are matched case- and space-insensitively only; similar
 * spellings ("Raju Store" vs "Raju General Store") stay separate rather than being guessed together.
 */
export interface RetailerOrderRef {
  orderId: string;
  batchId: string;
  documentName: string;
  approvedAt: string;
  voucherDate: string;
  lineCount: number;
  demo: boolean;
}

export interface RetailerPendingRef {
  batchId: string;
  documentName: string;
  uploadedAt: string;
  lineCount: number;
}

export interface RetailerSummary {
  /** URL-safe identity: the normalised name. */
  key: string;
  /** The most recent spelling seen. */
  name: string;
  orders: RetailerOrderRef[];
  /** Documents still in review that name this retailer (no order yet). */
  pending: RetailerPendingRef[];
  lastActivity: string;
  /**
   * What this retailer ordered (D-073), from its draft orders and documents in review: one entry per product and
   * unit (different units are never added together). `quantity` is null when a quantity was missing or unclear.
   */
  products: RetailerProduct[];
  /** Delivery notes as written on its slips / orders, newest first, without repeats. */
  deliveryNotes: string[];
  /** Address and phone as last written on one of its documents (D-083); null when no document gives them. */
  details: { address: string | null; phone: string | null };
}

export interface RetailerProduct {
  name: string;
  unit: string | null;
  quantity: number | null;
  lines: number;
}

/**
 * Store details the data model does not hold yet (no retailer master data, D-062). Shown as "not recorded" for each
 * store rather than assumed: stores differ in category and needs, so nothing is filled in for them.
 */
export const RETAILER_DETAILS_NOT_RECORDED = ["Category", "Contact", "Address"] as const;

/**
 * A slip's own list numbering in front of a store's name (D-111): "1) ", "(2) ", "3. ", "4: ", "5] ", "6 - " or a
 * bullet. A number with no such mark is part of the name ("786 General Store", "7 Eleven Mart", "1st Choice"), and so
 * is one followed by another digit ("3.5 Star Mart") or joined by a hyphen ("24-7 Mart").
 */
const LIST_MARKER = /^\s*(?:\(\s*\d{1,3}\s*\)|\d{1,3}\s*[.):\]](?!\d)|\d{1,3}\s*[-–—](?=\s)|[•·▪◦‣*\-–—](?=\s))\s*/u;

/**
 * A retailer's name without the slip's list numbering, with its spacing tidied (D-111). Only the start of a store's
 * name is touched; product names, quantities and other fields never pass through here. A name that would be left
 * empty is kept as it was.
 */
export function stripListMarker(name: string): string {
  const tidy = (s: string) => s.replace(/\s+/g, " ").trim();
  return tidy(name.replace(LIST_MARKER, "")) || tidy(name);
}

/** The name a retailer is recognised by: list numbering, case and spacing aside (D-083, D-111). */
export function retailerKey(name: string): string {
  return stripListMarker(name.normalize("NFKC")).toLowerCase();
}

/** Retailer sections waiting for a person to say which store they are: they belong to no retailer yet (D-083). */
export function unplacedGroupIds(state: ReviewState): Set<string> {
  const pending = (state.understanding?.placements ?? []).filter((p) => p.decision === "needs_choice" && !p.answered);
  return new Set(pending.map((p) => p.groupId).filter((id) => state.groups.some((g) => g.id === id)));
}

/** Groups approved draft orders and in-review documents by retailer name, newest activity first. */
export function summariseRetailers(orders: OrderDraft[], batches: Batch[]): RetailerSummary[] {
  const byKey = new Map<string, RetailerSummary>();
  const entry = (name: string, at: string) => {
    const key = retailerKey(name);
    let r = byKey.get(key);
    if (!r) {
      r = { key, name: name.trim().replace(/\s+/g, " "), orders: [], pending: [], lastActivity: at, products: [], deliveryNotes: [], details: { address: null, phone: null } };
      byKey.set(key, r);
    }
    if (at > r.lastActivity) {
      r.lastActivity = at;
      r.name = name.trim().replace(/\s+/g, " ");
    }
    return r;
  };

  const detailsAt = new Map<string, string>();
  const notes = new Map<string, { text: string; at: string }[]>();
  const note = (r: RetailerSummary, text: string | null | undefined, at: string) => {
    const t = text?.trim();
    if (t) notes.set(r.key, [...(notes.get(r.key) ?? []), { text: t, at }]);
  };
  const product = (r: RetailerSummary, name: string | null | undefined, unit: string | null | undefined, quantity: unknown) => {
    const n = name?.trim();
    if (!n) return;
    const u = unit?.trim() || null;
    let p = r.products.find((x) => x.name.toLowerCase() === n.toLowerCase() && (x.unit ?? "").toLowerCase() === (u ?? "").toLowerCase());
    if (!p) r.products.push((p = { name: n, unit: u, quantity: 0, lines: 0 }));
    p.lines += 1;
    const q = typeof quantity === "number" ? quantity : typeof quantity === "string" && quantity.trim() !== "" ? Number(quantity) : NaN;
    p.quantity = p.quantity === null || !Number.isFinite(q) ? null : p.quantity + q;
  };

  for (const o of orders) {
    if (!o.header.partyName.trim()) continue;
    const r = entry(o.header.partyName, o.source.approvedAt);
    for (const l of o.lines) product(r, l.itemName, l.unit, l.qnty);
    note(r, o.header.narration, o.source.approvedAt);
    r.orders.push({
      orderId: o.id,
      batchId: o.batchId,
      documentName: o.source.documentName,
      approvedAt: o.source.approvedAt,
      voucherDate: o.header.voucherDate,
      lineCount: o.lines.length,
      demo: o.source.demo,
    });
  }

  for (const b of batches) {
    if (b.status !== "in_review" || !b.review) continue;
    const unplaced = unplacedGroupIds(b.review);
    for (const g of b.review.groups) {
      const name = g.retailerName.value?.trim();
      if (!name || unplaced.has(g.id)) continue; // an unnamed or unconfirmed retailer is a review issue on the document, not a retailer
      const r = entry(name, b.createdAt);
      if (g.details && b.createdAt >= (detailsAt.get(r.key) ?? "")) {
        r.details = { address: g.details.address ?? r.details.address, phone: g.details.phone ?? r.details.phone };
        detailsAt.set(r.key, b.createdAt);
      }
      for (const row of b.review.rows.filter((x) => x.groupId === g.id)) {
        product(r, row.productName.value, row.unit.value, row.quantity.status === "present" ? row.quantity.value : null);
      }
      note(r, g.deliveryOrInstructions.value, b.createdAt);
      r.pending.push({
        batchId: b.id,
        documentName: b.document.originalName,
        uploadedAt: b.createdAt,
        lineCount: b.review.rows.filter((r) => r.groupId === g.id).length,
      });
    }
  }

  const all = [...byKey.values()];
  for (const r of all) {
    r.orders.sort((a, b) => b.approvedAt.localeCompare(a.approvedAt));
    r.pending.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    r.products.sort((a, b) => a.name.localeCompare(b.name) || (a.unit ?? "").localeCompare(b.unit ?? ""));
    const seen = new Set<string>();
    r.deliveryNotes = (notes.get(r.key) ?? [])
      .sort((a, b) => b.at.localeCompare(a.at))
      .map((n) => n.text)
      .filter((t) => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  }
  return all.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity) || a.name.localeCompare(b.name));
}
