"use client";

import { useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { DOCUMENT_FILTERS, DocumentsSection } from "@/components/documents-overview";
import type { BatchSummary, Filter } from "@/components/status";

/** How long the document list may take before the dashboard says it is still loading (D-145). */
export const SLOW_LIST_MS = 800;

/** Documents (D-074): every uploaded document with its status and review status; each opens its retailer-wise tables. */
export function Documents({ filterParam }: { filterParam: string | null }) {
  const initialFilter = filterParam && DOCUMENT_FILTERS.has(filterParam) ? (filterParam as Filter) : undefined;
  const [batches, setBatches] = useState<BatchSummary[] | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  // D-145: no "Loading…" flash on the dashboard; the hint appears only if the list is really slow to arrive.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_LIST_MS);
    return () => clearTimeout(timer);
  }, []);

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
      {!error && batches === null && slow && <p className="muted" role="status">Loading…</p>}
      {batches !== null && <DocumentsSection batches={batches} initialFilter={initialFilter} onChanged={load} />}
    </section>
  );
}
