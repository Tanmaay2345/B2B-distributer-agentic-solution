"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { STATUS_LABEL, api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { DocumentWorkspace } from "@/components/document-workspace";
import { DOCUMENTS_HREF, UPLOAD_HREF, documentBeingRead, documentHref, integrateHref } from "@/components/opening";
import { PageLoading } from "@/components/page-loading";
import type { BatchSummary } from "@/components/status";
import type { WorkspaceData } from "@/server/service";

/**
 * Retailers (D-062, D-073, D-074): opened from the sidebar it shows, in place, the retailer-wise tables of the latest
 * document (the newest in review, else the newest approved) — every retailer on one page, each in its own table, with
 * editing, typed and spoken commands, confirmation, undo and activity. One document at a time: documents are never
 * combined. Other documents open from Documents.
 */
export default function RetailersPage() {
  const [data, setData] = useState<{ batches: BatchSummary[]; workspace: WorkspaceData | null } | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api<{ batches: BatchSummary[]; workspace: WorkspaceData | null }>("/api/workspace/latest"));
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // The agent is reading a document: Retailers is where that is shown, so coming back here returns to it (D-088).
  const router = useRouter();
  const reading = data ? documentBeingRead(data.batches, Date.now()) : null;
  useEffect(() => {
    if (reading) router.replace(integrateHref(reading));
  }, [reading, router]);

  if (error) {
    return (
      <section aria-label="Retailers">
        <ErrorNote error={error} />
        <button className="btn" onClick={load}>Try again</button>
      </section>
    );
  }
  if (data === null || reading) return <PageLoading label="Opening retailers…" />;

  const { batches, workspace } = data;
  if (workspace) {
    const others = batches.length - 1;
    return (
      <>
        <p className="small muted" role="note">
          Showing the retailer-wise tables of the latest document.
          {others > 0 && (
            <>
              {" "}
              <Link href={DOCUMENTS_HREF}>Open another document ({others} more)</Link>
            </>
          )}
        </p>
        <DocumentWorkspace key={workspace.view.batch.id} id={workspace.view.batch.id} initial={workspace} />
      </>
    );
  }

  // Nothing with tables yet: say why, and where to go next.
  const newest = [...batches].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  return (
    <section aria-labelledby="retailers-h">
      <h1 id="retailers-h" className="page-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/shop.png" alt="" width={24} height={24} />
        Retailers
      </h1>
      {newest ? (
        <p className="muted">
          No retailer tables yet. The latest upload, <Link href={documentHref(newest.id)}>{newest.originalName}</Link>, is{" "}
          {(STATUS_LABEL[newest.status] ?? newest.status).toLowerCase()}. Its retailers appear here once it has been
          read.
        </p>
      ) : (
        <p className="muted">
          No retailer tables yet. <Link href={UPLOAD_HREF}>Upload a document</Link>; once it has been read, its retailers appear here.
        </p>
      )}
    </section>
  );
}
