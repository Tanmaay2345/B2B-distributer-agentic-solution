"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState } from "react";
import { api, formatDate, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import type { RetailerSummary } from "@/domain/retailers";
import { recordHref } from "@/components/opening";

/** One retailer: its draft orders and the documents in review that name it (D-062). */
export default function RetailerPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = use(params);
  const wanted = decodeURIComponent(key);
  const [retailer, setRetailer] = useState<RetailerSummary | null | undefined>(undefined);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const { retailers } = await api<{ retailers: RetailerSummary[] }>("/api/retailers");
      setRetailer(retailers.find((r) => r.key === wanted) ?? null);
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, [wanted]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section aria-labelledby="retailer-h">
      <p className="small">
        <Link href="/retailers">← Retailers</Link>
      </p>
      {error && (
        <>
          <ErrorNote error={error} />
          <button className="btn" onClick={load}>Try again</button>
        </>
      )}
      {!error && retailer === undefined && <p className="muted">Loading…</p>}
      {retailer === null && <p className="muted">No retailer with this name in your documents or orders.</p>}
      {retailer && (
        <>
          <h1 id="retailer-h" className="page-title">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/figma/online-shop.png" alt="" width={24} height={24} />
            {retailer.name}
          </h1>
          <p className="small muted">Profile details (address, phone, Diamond party code) are not stored yet; only what the documents show.</p>

          <h2 className="section-title">Draft orders ({retailer.orders.length})</h2>
          {retailer.orders.length === 0 ? (
            <p className="muted">No approved orders yet.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid list-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Document</th>
                    <th>Voucher date</th>
                    <th>Approved</th>
                    <th className="num">Lines</th>
                  </tr>
                </thead>
                <tbody>
                  {retailer.orders.map((o) => (
                    <tr key={o.orderId}>
                      <td>
                        <Link href={`/orders/${o.orderId}`}>Draft order</Link> {o.demo && <span className="badge demo">DEMO DATA</span>}
                      </td>
                      <td className="small">
                        <Link href={recordHref(o.batchId)}>{o.documentName}</Link>
                      </td>
                      <td>{formatDate(o.voucherDate)}</td>
                      <td>{new Date(o.approvedAt).toLocaleString("en-IN")}</td>
                      <td className="num">{o.lineCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h2 className="section-title">Documents in review ({retailer.pending.length})</h2>
          {retailer.pending.length === 0 ? (
            <p className="muted">None.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid list-table">
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Uploaded</th>
                    <th className="num">Lines for this retailer</th>
                    <th>Next step</th>
                  </tr>
                </thead>
                <tbody>
                  {retailer.pending.map((d) => (
                    <tr key={d.batchId}>
                      <td>
                        <Link href={recordHref(d.batchId)}>{d.documentName}</Link>
                      </td>
                      <td>{new Date(d.uploadedAt).toLocaleString("en-IN")}</td>
                      <td className="num">{d.lineCount}</td>
                      <td>
                        <Link className="btn" href={recordHref(d.batchId)}>Continue review</Link>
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
