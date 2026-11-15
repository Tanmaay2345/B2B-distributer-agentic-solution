import { Documents } from "@/components/documents-page";

/**
 * Documents (D-074), the dashboard the app opens on (D-145). Rendered on the server with its filter, so it needs no
 * Suspense "Loading…" screen before it appears; only the document list itself waits for the API.
 */
export default async function DocumentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { filter } = await searchParams;
  return <Documents filterParam={typeof filter === "string" ? filter : null} />;
}
