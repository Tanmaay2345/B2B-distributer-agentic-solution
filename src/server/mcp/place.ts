import type { ExtractionOutput } from "@/domain/extraction";
import { retailerKey } from "@/domain/retailers";
import type { ReviewState } from "@/domain/types";

/** First note written on every invoice Claude adds. Used to recognise those documents later. */
export const MCP_NOTE = "Added by Claude via MCP";

export function isMcpReview(review: ReviewState): boolean {
  return review.documentNotes.some((note) => note.startsWith(MCP_NOTE));
}

export function mcpInvoiceDate(review: ReviewState): string | null {
  const note = review.documentNotes.find((item) => item.startsWith("Invoice date: "));
  const value = note?.slice("Invoice date: ".length).trim();
  return value || null;
}

/** Same store, ignoring case and spacing: reuse the name already on record. */
export function canonicalRetailerName(name: string, known: string[]): string {
  const key = retailerKey(name);
  return known.find((candidate) => retailerKey(candidate) === key) ?? name;
}

/**
 * Claude already confirmed the shop name. A name that is not already on record is a new retailer,
 * even when it looks a little like another store. A similar-name question would hide the retailer
 * from the retailer list until someone answered it.
 */
export function keepConfirmedRetailers(review: ReviewState): { review: ReviewState; groupIds: string[] } {
  const understanding = review.understanding;
  if (!understanding) return { review, groupIds: [] };
  const groupIds = understanding.placements.filter((placement) => placement.decision === "needs_choice" && placement.reason === "similar").map((placement) => placement.groupId);
  if (groupIds.length === 0) return { review, groupIds };
  const named = new Set(groupIds);
  return {
    groupIds,
    review: {
      ...review,
      understanding: {
        ...understanding,
        placements: understanding.placements.map((placement) =>
          named.has(placement.groupId) ? { groupId: placement.groupId, decision: "new", reason: null, candidates: [], answered: false } : placement,
        ),
      },
    },
  };
}

/** The placement step reads only the document type and date from this output. No reader is called. */
export function mcpExtractionOutput(review: ReviewState, invoiceDate: string | null): ExtractionOutput {
  return {
    is_sales_document: true,
    document_type: "invoice",
    ...(invoiceDate ? { document_date: { status: "present" as const, value: invoiceDate, raw: invoiceDate } } : {}),
    retailer_groups: [],
    unassigned_rows: [],
    document_notes: review.documentNotes,
  };
}
