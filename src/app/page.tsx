import { redirect } from "next/navigation";
import { DOCUMENTS_HREF } from "@/components/opening";
import { UploadPage } from "@/components/upload-page";

/**
 * Opening the app at `/` (D-145, replaces D-059's client-side jump): the server sends the person straight to the
 * Documents dashboard — no blank "Loading…" step in the browser first. `/` itself is still Upload Doc when asked for
 * (`?upload=1`, the sidebar link) or while an upload is being tracked (`?doc=`). Sign-in is unchanged: the dashboard
 * opens for everyone, and its data needs a session (or the Production demo workspace) as before (D-063, D-064).
 */
export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const doc = typeof params.doc === "string" && params.doc ? params.doc : null;
  if (params.upload === undefined && doc === null) redirect(DOCUMENTS_HREF);
  return <UploadPage doc={doc} />;
}
