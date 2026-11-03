"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { AgentPanel } from "@/components/agent-panel";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { UPLOAD_HREF } from "@/components/opening";
import { DocumentList, type BatchSummary, type Filter } from "@/components/status";
import { navigationHref } from "@/components/workspace-command";

/**
 * Records (D-072): the central place for this organisation's uploaded documents and the data read from them
 * (GET /api/batches). Each document opens its workspace at /records/:id (retailer tables, assistant, activity).
 */
export default function RecordsPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Records />
    </Suspense>
  );
}

/** Totals shown above the list; counted from the list itself. */
function RecordsSummary({ batches }: { batches: BatchSummary[] }) {
  const inReview = batches.filter((b) => b.status === "in_review");
  const toFix = inReview.filter((b) => (b.blockingCount ?? 0) > 0).length;
  const facts = [
    { label: "Documents", value: batches.length },
    { label: "In review", value: inReview.length },
    { label: "Need fixes", value: toFix },
    { label: "Approved", value: batches.filter((b) => b.status === "populated").length },
    { label: "Retailers", value: batches.reduce((n, b) => n + b.retailerCount, 0) },
    { label: "Product lines", value: batches.reduce((n, b) => n + b.rowCount, 0) },
  ];
  return (
    <dl className="records-summary" aria-label="Records summary">
      {facts.map((f) => (
        <div key={f.label}>
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const FILTERS = new Set(["attention", "all", "uploaded", "extracting", "extraction_failed", "in_review", "populated", "cancelled"]);

function Records() {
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
        Records
      </h1>
      <p className="small muted">
        Your uploaded documents and the data read from them. Open a document to review its retailer tables, change them by typing or speaking, and see its history.{" "}
        <Link href={UPLOAD_HREF}>Upload a new document</Link>
      </p>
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
          No documents uploaded yet. <Link href={UPLOAD_HREF}>Upload one</Link>.
        </p>
      )}
      {batches !== null && batches.length > 0 && <RecordsSummary batches={batches} />}
      {batches !== null && batches.length > 0 && <DocumentList key={initialFilter ?? "default"} batches={batches} initialFilter={initialFilter} />}
    </section>
  );
}
