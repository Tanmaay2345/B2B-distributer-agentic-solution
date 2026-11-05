"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState } from "react";
import { api, formatDate, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { RETAILER_DETAILS_NOT_RECORDED, type RetailerSummary } from "@/domain/retailers";
import { documentHref } from "@/components/opening";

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
          <h2 className="section-title">Store details</h2>
          <dl className="retailer-details" aria-label="Store details">
            {RETAILER_DETAILS_NOT_RECORDED.map((label) => {
              const written = label === "Contact" ? retailer.details.phone : label === "Address" ? retailer.details.address : null;
              return (
                <div key={label}>
                  <dt>{label}</dt>
                  {written ? <dd>{written}</dd> : <dd className="muted">Not recorded</dd>}
                </div>
              );
            })}
            <div>
              <dt>Diamond party code</dt>
              <dd className="muted">Not recorded</dd>
            </div>
            <div>
              <dt>Delivery notes</dt>
              <dd>
                {retailer.deliveryNotes.length === 0 ? (
                  <span className="muted">None on its documents</span>
                ) : (
                  retailer.deliveryNotes.map((n) => <div key={n}>“{n}”</div>)
                )}
              </dd>
            </div>
          </dl>
          <p className="small muted">
            Contact and address appear only when written on one of this store&apos;s documents; nothing is assumed. The rest comes from its own
            documents and orders.
          </p>

          <h2 className="section-title">Products ordered ({retailer.products.length})</h2>
          {retailer.products.length === 0 ? (
            <p className="muted">No products yet.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid list-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Unit</th>
                    <th className="num">Total quantity</th>
                    <th className="num">Lines</th>
                  </tr>
                </thead>
                <tbody>
                  {retailer.products.map((p) => (
                    <tr key={`${p.name}|${p.unit ?? ""}`}>
                      <td>{p.name}</td>
                      <td>{p.unit ?? <span className="muted">not written</span>}</td>
                      <td className="num">{p.quantity ?? <span className="muted" title="A quantity was missing or unclear">?</span>}</td>
                      <td className="num">{p.lines}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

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
                        <Link href={documentHref(o.batchId)}>{o.documentName}</Link>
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
                        <Link href={documentHref(d.batchId)}>{d.documentName}</Link>
                      </td>
                      <td>{new Date(d.uploadedAt).toLocaleString("en-IN")}</td>
                      <td className="num">{d.lineCount}</td>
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
