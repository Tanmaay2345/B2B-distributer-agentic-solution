export interface ListedDocument {
  id: string;
  status: string;
  createdAt: string;
}

/** The document Retailers shows: the newest in review, else the newest approved one; null when none has tables. */
export function latestRetailerDocument(documents: ListedDocument[]): string | null {
  const newest = (status: string) =>
    documents.filter((d) => d.status === status).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]?.id ?? null;
  return newest("in_review") ?? newest("populated");
}
