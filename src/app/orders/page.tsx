"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { api, formatDate, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { retailerKey } from "@/domain/retailers";
import type { OrderDraft } from "@/domain/types";
import type { AwaitingReview } from "@/server/service";
import { documentHref } from "@/components/opening";

/**
 * Order (D-062): the organisation's draft orders, one per retailer per approved document (never
 * merged), and the documents still in review, whose retailers have no order yet. Read-only:
 * approval stays an explicit action on the document's own review page.
 */
export default function OrdersPage() {
  return (
    <Suspense fallback={<p className="muted">Loading…</p>}>
      <Orders />
    </Suspense>
  );
}

function Orders() {
  // "Show the orders for Raju General Store" (voice or typed) arrives as ?retailer=…
  const retailer = useSearchParams().get("retailer")?.trim() || null;
  const [data, setData] = useState<{ orders: OrderDraft[]; awaitingReview: AwaitingReview[] } | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api<{ orders: OrderDraft[]; awaitingReview: AwaitingReview[] }>("/api/orders"));
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const key = retailer ? retailerKey(retailer) : null;
  const orders = data ? (key ? data.orders.filter((o) => retailerKey(o.header.partyName) === key) : data.orders) : [];
  const awaiting = data
    ? data.awaitingReview
        .map((d) => (key ? { ...d, retailers: d.retailers.filter((r) => r.name && retailerKey(r.name) === key) } : d))
        .filter((d) => !key || d.retailers.length > 0)
    : [];

  return (
    <section aria-labelledby="orders-h">
      <h1 id="orders-h" className="page-title">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/figma/purchase-order.png" alt="" width={24} height={24} />
        {retailer ? <>Orders for {retailer}</> : "Order"}
      </h1>
      {retailer && (
        <p className="small">
          <Link href="/orders">Show all orders</Link>
        </p>
      )}

      {error && (
        <>
          <ErrorNote error={error} />
          <button className="btn" onClick={load}>Try again</button>
        </>
      )}
      {!error && data === null && <p className="muted">Loading…</p>}

      {data && (
        <>
          <h2 className="section-title">Draft orders ({orders.length})</h2>
          <p className="small muted">
            One draft per retailer per approved document; products of different retailers are never combined. Drafts are not entered in Diamond
            and cannot be edited here.
          </p>
          {orders.length === 0 ? (
            <p className="muted">
              {retailer ? `No draft orders for “${retailer}”.` : "No draft orders yet."} Orders are created when a reviewed document is approved.
            </p>
          ) : (
            <div className="table-scroll">
              <table className="grid list-table">
                <thead>
                  <tr>
                    <th>Retailer</th>
                    <th>Products</th>
                    <th>Document</th>
                    <th>Voucher date</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <Link href={`/orders/${o.id}`}>{o.header.partyName}</Link>
                      </td>
                      <td>
                        <ul className="order-lines">
                          {o.lines.map((l) => (
                            <li key={l.sNo}>
                              {l.itemName} — {l.qnty} {l.unit}
                              {l.rate !== null && <span className="muted"> @ {l.rate}</span>}
                            </li>
                          ))}
                        </ul>
                      </td>
                      <td className="small">
                        <Link href={documentHref(o.batchId)}>{o.source.documentName}</Link>
                      </td>
                      <td>{formatDate(o.header.voucherDate)}</td>
                      <td>
                        <span className="badge populated">Draft</span> {o.source.demo && <span className="badge demo">DEMO DATA</span>}
                        <div className="small muted">not entered in Diamond</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h2 className="section-title">Waiting for review ({awaiting.length})</h2>
          <p className="small muted">These documents are not approved yet, so their retailers have no order. Approve them on the review page.</p>
          {awaiting.length === 0 ? (
            <p className="muted">Nothing is waiting for review.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid list-table">
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Uploaded</th>
                    <th>Retailers on it</th>
                    <th>Next step</th>
                  </tr>
                </thead>
                <tbody>
                  {awaiting.map((d) => (
                    <tr key={d.batchId}>
                      <td>
                        <Link href={documentHref(d.batchId)}>{d.documentName}</Link> {d.demo && <span className="badge demo">DEMO DATA</span>}
                      </td>
                      <td>{new Date(d.uploadedAt).toLocaleString("en-IN")}</td>
                      <td className="small">
                        {d.retailers.map((r, i) => (
                          <div key={i}>
                            {r.name ?? <span className="muted">Retailer name missing</span>} ({r.lineCount} line{r.lineCount === 1 ? "" : "s"})
                          </div>
                        ))}
                        {!key && d.unassignedLines > 0 && <div className="muted">{d.unassignedLines} line(s) without a retailer</div>}
                      </td>
                      <td>
                        <Link className="btn" href={documentHref(d.batchId)}>Continue review</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
