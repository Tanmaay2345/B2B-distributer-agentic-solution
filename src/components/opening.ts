/**
 * The screen the app opens on (D-059, D-072). `/` opens the newest document that is waiting for review — in Records,
 * where documents and their tables now live. The upload area is shown when nothing waits, or when the person asked to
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

/** Records (D-072): the overview of this organisation's documents, and one document's workspace. */
export const RECORDS_HREF = "/records";
export const recordHref = (batchId: string) => `${RECORDS_HREF}/${encodeURIComponent(batchId)}`;
