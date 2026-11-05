export interface ListedDocument {
  id: string;
  status: string;
  createdAt: string;
  updatedAt?: string;
}

/** Same limit as `isExtractionStale`: past it a reading is lost, and Retailers must not keep sending anyone to it. */
const READING_LOST_MS = 5 * 60 * 1000;

/** The document the agent is reading right now, so Retailers can return to it (D-088); null when none is. */
export function documentBeingRead(documents: ListedDocument[], now: number): string | null {
  const started = (d: ListedDocument) => Date.parse(d.updatedAt ?? d.createdAt);
  return documents.filter((d) => d.status === "extracting" && now - started(d) <= READING_LOST_MS).sort((a, b) => started(b) - started(a))[0]?.id ?? null;
}

/** The document Retailers shows: the newest in review, else the newest approved one; null when none has tables. */
export function latestRetailerDocument(documents: ListedDocument[]): string | null {
  const newest = (status: string) =>
    documents.filter((d) => d.status === status).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]?.id ?? null;
  return newest("in_review") ?? newest("populated");
}
