"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { ApiError, api, postForm, postJson } from "@/components/api";
import { SignInPrompt } from "@/components/assistant";
import { UPLOAD_HREF, integrateHref, openingDocument, documentHref, type ListedDocument } from "@/components/opening";
import { prepareDemoPass, withDemoPass } from "@/components/demo-pass";
import { UploadPanel, type DocumentStatus, type UploadDeps } from "@/components/upload";

/** Upload Doc [Figma 442:2 shell]. The tracked document id stays in ?doc= so a reload keeps showing its status. */
function UploadPage() {
  const router = useRouter();
  const params = useSearchParams();
  const doc = params.get("doc");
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
      onReadingStarted={(id) => router.push(integrateHref(id))}
      onReadDone={(id) => router.push(integrateHref(id))}
    />
  );
}

/**
 * Opening the app at `/` (D-059): go to the newest document waiting for review — the Figma 442:2 Starting Screen —
 * or show the upload area when nothing waits, when the person chose Upload Doc (`?upload=1`) or is tracking an
 * upload (`?doc=`). If the documents cannot be loaded, the upload area is shown with the reason.
 */
function OpeningScreen() {
  const router = useRouter();
  const params = useSearchParams();
  const direct = params.has("upload") || params.has("doc");
  const [state, setState] = useState<"checking" | "upload" | { error: string; code?: string }>(direct ? "upload" : "checking");
  useEffect(() => {
    if (direct) return setState("upload");
    let cancelled = false;
    api<{ batches: ListedDocument[] } | ListedDocument[]>("/api/batches")
      .then((data) => {
        if (cancelled) return;
        const target = openingDocument(Array.isArray(data) ? data : data.batches);
        if (target) router.replace(documentHref(target));
        else setState("upload");
      })
      .catch((e: ApiError) => !cancelled && setState({ error: e.message, code: e.code }));
    return () => {
      cancelled = true;
    };
  }, [direct, router]);
  if (state === "checking") return <p className="muted">Loading…</p>;
  return (
    <>
      {/* Signed out (D-063): the Home screen still opens; its data waits for sign-in. */}
      {typeof state === "object" && state.code === "UNAUTHENTICATED" && <SignInPrompt />}
      {typeof state === "object" && state.code !== "UNAUTHENTICATED" && (
        <div className="banner error" role="alert">
          Your documents could not be loaded: {state.error}
        </div>
      )}
      <UploadPage />
    </>
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <OpeningScreen />
    </Suspense>
  );
}
