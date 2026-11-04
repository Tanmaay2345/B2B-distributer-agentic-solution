"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { DOCUMENT_FILTERS, DocumentsSection } from "@/components/documents-overview";
import type { BatchSummary, Filter } from "@/components/status";

/** Documents (D-074): every uploaded document with its status and review status; each opens its retailer-wise tables. */
export default function DocumentsPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Documents />
    </Suspense>
  );
}

function Documents() {
  const filterParam = useSearchParams().get("filter");
  const initialFilter = filterParam && DOCUMENT_FILTERS.has(filterParam) ? (filterParam as Filter) : undefined;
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
    <section aria-labelledby="documents-h">
      <h1 id="documents-h" className="page-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/folder.png" alt="" width={24} height={24} />
        Documents
      </h1>
      {error && (
        <>
          <ErrorNote error={error} />
          <button className="btn" onClick={load}>Try again</button>
        </>
      )}
      {!error && batches === null && <p className="muted">Loading…</p>}
      {batches !== null && <DocumentsSection batches={batches} initialFilter={initialFilter} onChanged={load} />}
    </section>
  );
}
