"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { DocumentWorkspace } from "@/components/document-workspace";
import { DOCUMENTS_HREF, UPLOAD_HREF } from "@/components/opening";
import { PageLoading } from "@/components/page-loading";
import type { BatchSummary } from "@/components/status";
import type { WorkspaceData } from "@/server/service";

/**
 * Voice Assistant (D-062, D-078): a voice-first screen. It opens the newest document in review with the assistant beside
 * its retailer tables and starts listening (the browser asks for the microphone first). Everything goes through the same
 * server path as everywhere else: transcription (Gnani), the command interpreter, a proposal, the employee's
 * confirmation, the audited change. There is no text box; other documents open from Documents.
 */
export default function AssistantPage() {
  const [docs, setDocs] = useState<BatchSummary[] | null>(null);
  /** The newest document's screen, when it is the one in review: it arrives with the list, in one request (D-087). */
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const b = await api<{ batches: BatchSummary[]; workspace: WorkspaceData | null }>("/api/workspace/latest");
      setWorkspace(b.workspace);
      setDocs(b.batches.filter((d) => d.status === "in_review").sort((x, y) => y.createdAt.localeCompare(x.createdAt)));
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (error) {
    return (
      <section aria-label="Voice Assistant">
        <ErrorNote error={error} />
        <button className="btn" onClick={load}>Try again</button>
      </section>
    );
  }
  if (docs === null) return <PageLoading label="Opening the Voice Assistant…" />;
  if (docs.length === 0) {
    return (
      <section aria-labelledby="assistant-h" className="vf-empty">
        <h1 id="assistant-h" className="page-title">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/figma/micro.png" alt="" width={24} height={24} />
          Voice Assistant
        </h1>
        <p>Abhi koi document review ke liye nahi hai. Pehle document upload kijiye — phir yahan bol kar uski tables badaliye.</p>
        <p className="small muted">No document is waiting for review. Upload one first, then change its tables by voice here.</p>
        <p>
          <Link className="btn primary" href={UPLOAD_HREF}>Upload Doc</Link> <Link className="btn" href={DOCUMENTS_HREF}>Documents</Link>
        </p>
      </section>
    );
  }
  const latest = docs[0];
  return (
    <>
      <p className="small muted" role="note">
        Voice Assistant: the newest document in review.
        {docs.length > 1 && (
          <>
            {" "}
            <Link href={DOCUMENTS_HREF}>Open another document ({docs.length - 1} more)</Link>
          </>
        )}
      </p>
      <DocumentWorkspace key={latest.id} id={latest.id} mode="conversation" autoListen initial={workspace?.view.batch.id === latest.id ? workspace : undefined} />
    </>
  );
}
