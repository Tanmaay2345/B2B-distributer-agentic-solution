"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { AgentPanel } from "@/components/agent-panel";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { DocumentList, type BatchSummary, type Filter } from "@/components/status";
import { navigationHref } from "@/components/workspace-command";

/** Documents: every upload of this organisation with its real status (GET /api/batches). */
export default function DocumentsPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Documents />
    </Suspense>
  );
}

const FILTERS = new Set(["attention", "all", "uploaded", "extracting", "extraction_failed", "in_review", "populated", "cancelled"]);

function Documents() {
  const router = useRouter();
  const param = useSearchParams().get("filter");
  const initialFilter = param && FILTERS.has(param) ? (param as Filter) : undefined;
  const [batches, setBatches] = useState<BatchSummary[] | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setBatches((await api<{ batches: BatchSummary[] }>("/api/batches")).batches);
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section aria-labelledby="docs-h">
      <h1 id="docs-h" className="page-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/folder.png" alt="" width={24} height={24} />
        Documents
      </h1>
      {/* The deterministic agent works across these documents (D-034/D-035); it refreshes the list when it changes something. */}
      <AgentPanel onChanged={load} onNavigate={(to, retailer) => router.push(navigationHref(to, retailer))} />
      {error && (
        <>
          <ErrorNote error={error} />
          <button className="btn" onClick={load}>Try again</button>
        </>
      )}
      {!error && batches === null && <p className="muted">Loading…</p>}
      {batches !== null && batches.length === 0 && (
        <p className="muted">
          No documents uploaded yet. <Link href="/">Upload one</Link>.
        </p>
      )}
      {batches !== null && batches.length > 0 && <DocumentList key={initialFilter ?? "default"} batches={batches} initialFilter={initialFilter} />}
    </section>
  );
}
