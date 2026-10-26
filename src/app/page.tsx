"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useMemo, useState } from "react";
import { api, postForm, postJson } from "@/components/api";
import { UploadPanel, type DocumentStatus, type UploadDeps } from "@/components/upload";
import { WorkspaceCommand, navigationHref } from "@/components/workspace-command";

/** Upload Doc [Figma 442:2 shell]. The tracked document id stays in ?doc= so a reload keeps showing its status. */
function UploadPage() {
  const router = useRouter();
  const params = useSearchParams();
  const doc = params.get("doc");
  /** Bumped when the assistant's "read this document" offer is accepted; the upload card then reads. */
  const [readRequest, setReadRequest] = useState(0);
  const deps = useMemo<UploadDeps>(
    () => ({
      upload: (file, onProgress) => {
        const form = new FormData();
        form.append("file", file);
        return postForm("/api/batches", form, onProgress);
      },
      status: (id) => api<DocumentStatus>(`/api/batches/${encodeURIComponent(id)}`),
      read: (id, opts = {}) => postJson(`/api/batches/${encodeURIComponent(id)}/extract`, opts.allowPaid ? { allowPaid: true } : {}),
      manual: (id) => postJson(`/api/batches/${encodeURIComponent(id)}/manual`, {}),
    }),
    [],
  );
  return (
    <>
      <UploadPanel
        deps={deps}
        initialBatchId={doc}
        readRequest={readRequest}
        onUploaded={(id) => router.replace(id ? `/?doc=${encodeURIComponent(id)}` : "/", { scroll: false })}
      />
      {/* The assistant (typed or spoken, D-046). "Read this document" refers to the document shown above. */}
      <WorkspaceCommand
        key={doc ?? "none"}
        batchId={doc ?? undefined}
        onNavigate={(to) => router.push(navigationHref(to))}
        onRead={() => setReadRequest((n) => n + 1)}
      />
    </>
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <UploadPage />
    </Suspense>
  );
}
