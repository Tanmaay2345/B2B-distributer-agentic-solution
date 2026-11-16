export { documentBeingRead, latestRetailerDocument } from "@/domain/opening";
export type { ListedDocument } from "@/domain/opening";
import type { ListedDocument } from "@/domain/opening";

/**
 * The screen the app opens on (D-059, D-073). `/` opens the newest document that is waiting for review — in Retailers,
 * where the extracted retailer-wise tables live. The upload area is shown when nothing waits, or when the person asked to
 * upload (`/?upload=1`, the sidebar's Upload Doc).
 */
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

export const documentHref = (batchId: string) => `${RETAILERS_HREF}/documents/${encodeURIComponent(batchId)}`;
/** The same tables, right after an upload: the document is shown being understood and organised (D-083). */
/** Right after an upload: the Retailer page shows the reading; `jobId` (when the reading is a job) keeps the page on that job across a refresh. */
export const integrateHref = (batchId: string, jobId?: string | null, existing?: "duplicate" | "lost_answer") =>
  `${documentHref(batchId)}?integrate=1${jobId ? `&job=${encodeURIComponent(jobId)}` : ""}${existing ? `&existing=${existing}` : ""}`;
/** The conversational workspace for one document (D-075): the assistant beside its retailer tables. */
export const conversationHref = (batchId: string) => `/assistant/documents/${encodeURIComponent(batchId)}`;
