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
 * Retailers (D-073, D-074): the extracted information, retailer by retailer. `/retailers` shows the latest document's
 * retailer-wise tables in place (`latestRetailerDocument`); any one document's tables are at `/retailers/documents/:id`.
 * Documents (`/documents`) lists every uploaded document.
 */
export const RETAILERS_HREF = "/retailers";
export const DOCUMENTS_HREF = "/documents";

/** The document Retailers shows: the newest in review, else the newest approved one; null when none has tables. */
export function latestRetailerDocument(documents: ListedDocument[]): string | null {
  const newest = (status: string) =>
    documents.filter((d) => d.status === status).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]?.id ?? null;
  return newest("in_review") ?? newest("populated");
}
export const documentHref = (batchId: string) => `${RETAILERS_HREF}/documents/${encodeURIComponent(batchId)}`;
/** The same tables, right after an upload: the document is shown being understood and organised (D-083). */
export const integrateHref = (batchId: string) => `${documentHref(batchId)}?integrate=1`;
/** The conversational workspace for one document (D-075): the assistant beside its retailer tables. */
export const conversationHref = (batchId: string) => `/assistant/documents/${encodeURIComponent(batchId)}`;
