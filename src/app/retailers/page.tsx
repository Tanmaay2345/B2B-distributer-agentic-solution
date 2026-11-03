"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { DOCUMENT_FILTERS, DocumentsSection } from "@/components/documents-overview";
import { documentHref, openingDocument } from "@/components/opening";
import type { BatchSummary, Filter } from "@/components/status";
import { RETAILER_DETAILS_NOT_RECORDED, type RetailerSummary } from "@/domain/retailers";

/**
 * Retailers (D-062, D-073): where the extracted information lives, retailer by retailer. Opened from the sidebar it
 * shows the newest document in review at its retailer-wise tables (/retailers/documents/:id — editing, voice,
 * confirmation, undo and history). `?all=1` — or nothing in review — shows the overview: every document (each opens
 * its retailer tables) and the store directory, one card per Kirana store. There is no retailer master list yet, so
 * category, contact and address show as not recorded for every store — never assumed — and nothing is invented.
 */
export default function RetailersPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Retailers />
    </Suspense>
  );
}

function Retailers() {
  const router = useRouter();
  const params = useSearchParams();
  const filterParam = params.get("filter");
  const initialFilter = filterParam && DOCUMENT_FILTERS.has(filterParam) ? (filterParam as Filter) : undefined;
  /** The sidebar's Retailers: straight to the retailer-wise tables of the newest document in review (as `/` does, D-059). */
  const openNewest = !params.has("all") && !filterParam;
  const [retailers, setRetailers] = useState<RetailerSummary[] | null>(null);
  const [batches, setBatches] = useState<BatchSummary[] | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [list, stores] = await Promise.all([api<{ batches: BatchSummary[] }>("/api/batches"), api<{ retailers: RetailerSummary[] }>("/api/retailers")]);
      const newest = openNewest ? openingDocument(list.batches) : null;
      if (newest) return router.replace(documentHref(newest));
      setBatches(list.batches);
      setRetailers(stores.retailers);
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, [openNewest, router]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section aria-labelledby="retailers-h">
      <h1 id="retailers-h" className="page-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/shop.png" alt="" width={24} height={24} />
        Retailers
      </h1>
      <p className="small muted">
        The information read from your documents, retailer by retailer, and the Kirana stores named in them. Store names are matched exactly
        (ignoring capitals and spaces). Category, contact and address are not stored yet, so they show as not recorded; nothing is assumed.
      </p>
      {error && (
        <>
          <ErrorNote error={error} />
          <button className="btn" onClick={load}>Try again</button>
        </>
      )}
      {!error && retailers === null && <p className="muted">Loading…</p>}
      {retailers !== null && retailers.length === 0 && (
        <p className="muted">
          No retailers yet. They appear once a document has been read. <Link href="/?upload=1">Upload a document</Link>.
        </p>
      )}
      {batches !== null && <DocumentsSection batches={batches} initialFilter={initialFilter} onChanged={load} />}
      {retailers !== null && <h2 className="section-title">Stores ({retailers.length})</h2>}
      {retailers !== null && retailers.length > 0 && (
        <ul className="retailer-cards" aria-label="Kirana stores">
          {retailers.map((r) => (
            <li key={r.key} className="retailer-card">
              <h2>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/figma/online-shop.png" alt="" width={20} height={20} />
                <Link href={`/retailers/${encodeURIComponent(r.key)}`}>{r.name}</Link>
              </h2>
              <dl>
                {RETAILER_DETAILS_NOT_RECORDED.map((label) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd className="muted">Not recorded</dd>
                  </div>
                ))}
                <div>
                  <dt>Delivery notes</dt>
                  <dd>{r.deliveryNotes[0] ?? <span className="muted">None on its documents</span>}</dd>
                </div>
                <div>
                  <dt>Products</dt>
                  <dd>
                    {r.products.length === 0 ? (
                      <span className="muted">None yet</span>
                    ) : (
                      <>
                        {r.products.slice(0, 3).map((p) => p.name).join(", ")}
                        {r.products.length > 3 && <span className="muted"> and {r.products.length - 3} more</span>}
                      </>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Orders</dt>
                  <dd>
                    {r.orders.length} draft order{r.orders.length === 1 ? "" : "s"} · {r.pending.length} document{r.pending.length === 1 ? "" : "s"} in review
                  </dd>
                </div>
                <div>
                  <dt>Last activity</dt>
                  <dd>{new Date(r.lastActivity).toLocaleString("en-IN")}</dd>
                </div>
              </dl>
              <Link className="btn" href={`/retailers/${encodeURIComponent(r.key)}`}>Open profile</Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
