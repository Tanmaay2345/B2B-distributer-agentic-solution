"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { AgentPanel } from "@/components/agent-panel";
import { UPLOAD_HREF } from "@/components/opening";
import { DocumentList, type BatchSummary, type Filter } from "@/components/status";
import { navigationHref } from "@/components/workspace-command";

/** Totals shown above the document list; counted from the list itself (D-072). */
export function DocumentsSummary({ batches }: { batches: BatchSummary[] }) {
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
    <dl className="records-summary" aria-label="Documents summary">
      {facts.map((f) => (
        <div key={f.label}>
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export const DOCUMENT_FILTERS = new Set(["attention", "all", "uploaded", "extracting", "extraction_failed", "in_review", "populated", "cancelled"]);

/**
 * The Documents page (D-074; formerly Records, D-072): every uploaded document with its totals,
 * status and review status; each opens its retailer-wise tables. The process-documents assistant stays here.
 */
export function DocumentsSection({ batches, initialFilter, onChanged }: { batches: BatchSummary[]; initialFilter?: Filter; onChanged: () => void }) {
  const router = useRouter();
  return (
    <section aria-labelledby="docs-h">
      <h2 id="docs-h" className="section-title">Documents ({batches.length})</h2>
      <p className="small muted">
        Each uploaded document with the products read from it, retailer by retailer. Open one to review, edit or change it by typing or speaking.{" "}
        <Link href={UPLOAD_HREF}>Upload a new document</Link>
      </p>
      {/* The deterministic agent works across these documents (D-034/D-035); it refreshes the page when it changes something. */}
      <AgentPanel onChanged={onChanged} onNavigate={(to, retailer) => router.push(navigationHref(to, retailer))} onOpen={(href) => router.push(href)} />
      {batches.length === 0 ? (
        <p className="muted">
          No documents uploaded yet. <Link href={UPLOAD_HREF}>Upload one</Link>.
        </p>
      ) : (
        <>
          <DocumentsSummary batches={batches} />
          <DocumentList key={initialFilter ?? "default"} batches={batches} initialFilter={initialFilter} />
        </>
      )}
    </section>
  );
}
