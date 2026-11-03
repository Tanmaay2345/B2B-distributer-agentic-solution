/**
 * The screen the app opens on (D-059, D-073). `/` opens the newest document that is waiting for review — in Retailers,
 * where the extracted retailer-wise tables live. The upload area is shown when nothing waits, or when the person asked to
 * upload (`/?upload=1`, the sidebar's Upload Doc).
 */
export interface ListedDocument {
  id: string;
  status: string;
  createdAt: string;
}

/** Where `/` should go: the newest document in review, or null to stay on the upload area. */
export function openingDocument(documents: ListedDocument[]): string | null {
  const waiting = documents.filter((d) => d.status === "in_review");
  waiting.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return waiting[0]?.id ?? null;
}

/** The sidebar's Upload Doc item: always the upload area, even when a document is waiting. */
export const UPLOAD_HREF = "/?upload=1";

/**
 * Retailers (D-073): the extracted information, retailer by retailer. `/retailers` opens the newest document in review
 * at its retailer-wise tables; `?all=1` is the overview (every document and the store directory); one document's
 * tables are at `/retailers/documents/:id`.
 */
export const RETAILERS_HREF = "/retailers";
export const RETAILERS_OVERVIEW_HREF = "/retailers?all=1";
export const documentHref = (batchId: string) => `${RETAILERS_HREF}/documents/${encodeURIComponent(batchId)}`;
