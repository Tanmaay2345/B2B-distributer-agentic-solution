import type { Batch, OrderDraft } from "./types";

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
}

export function retailerKey(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Groups approved draft orders and in-review documents by retailer name, newest activity first. */
export function summariseRetailers(orders: OrderDraft[], batches: Batch[]): RetailerSummary[] {
  const byKey = new Map<string, RetailerSummary>();
  const entry = (name: string, at: string) => {
    const key = retailerKey(name);
    let r = byKey.get(key);
    if (!r) {
      r = { key, name: name.trim().replace(/\s+/g, " "), orders: [], pending: [], lastActivity: at };
      byKey.set(key, r);
    }
    if (at > r.lastActivity) {
      r.lastActivity = at;
      r.name = name.trim().replace(/\s+/g, " ");
    }
    return r;
  };

  for (const o of orders) {
    if (!o.header.partyName.trim()) continue;
    entry(o.header.partyName, o.source.approvedAt).orders.push({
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
    for (const g of b.review.groups) {
      const name = g.retailerName.value?.trim();
      if (!name) continue; // an unnamed retailer is a review issue on the document, not a retailer
      entry(name, b.createdAt).pending.push({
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
  }
  return all.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity) || a.name.localeCompare(b.name));
}
