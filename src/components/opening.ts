/**
 * The screen the app opens on (D-059). Figma 442:2 "Starting Screen" shows the Upload Doc section with an uploaded
 * document's retailer tables, so `/` opens the newest document that is waiting for review. The bare upload area —
 * not drawn in Figma — is shown when nothing waits, or when the person asked to upload (`/?upload=1`).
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
