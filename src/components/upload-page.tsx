"use client";

import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { api, postForm, postJson } from "@/components/api";
import { UPLOAD_HREF, integrateHref } from "@/components/opening";
import { prepareDemoPass, withDemoPass } from "@/components/demo-pass";
import { UploadPanel, type DocumentStatus, type UploadDeps } from "@/components/upload";

/** Upload Doc [Figma 442:2 shell]. The tracked document id stays in ?doc= so a reload keeps showing its status. */
export function UploadPage({ doc }: { doc: string | null }) {
  const router = useRouter();
  const deps = useMemo<UploadDeps>(
    () => ({
      upload: (file, onProgress) => {
        const form = new FormData();
        form.append("file", file);
        return withDemoPass(() => postForm("/api/batches", form, onProgress));
      },
      status: (id) => api<DocumentStatus>(`/api/batches/${encodeURIComponent(id)}`),
      read: (id, opts = {}) => withDemoPass(() => postJson(`/api/batches/${encodeURIComponent(id)}/extract`, opts.allowPaid ? { allowPaid: true } : {})),
      manual: (id) => postJson(`/api/batches/${encodeURIComponent(id)}/manual`, {}),
      prepare: () => void prepareDemoPass(),
    }),
    [],
  );
  return (
    <UploadPanel
      deps={deps}
      initialBatchId={doc}
      onUploaded={(id) => router.replace(id ? `/?doc=${encodeURIComponent(id)}` : UPLOAD_HREF, { scroll: false })}
      onReadingStarted={(id, jobId) => router.push(integrateHref(id, jobId))}
      onExisting={(id, reason) => router.push(integrateHref(id, null, reason))}
      onReadDone={(id) => router.push(integrateHref(id))}
    />
  );
}
