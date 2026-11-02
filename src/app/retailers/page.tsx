"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import type { RetailerSummary } from "@/domain/retailers";

/**
 * Retailers (D-062): the shops named in this organisation's draft orders and documents in review.
 * There is no retailer master list yet, so nothing here is added by hand or invented.
 */
export default function RetailersPage() {
  const [retailers, setRetailers] = useState<RetailerSummary[] | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRetailers((await api<{ retailers: RetailerSummary[] }>("/api/retailers")).retailers);
    } catch (e) {
      const err = e as ApiError;
      setError({ message: err.message, code: err.code });
    }
  }, []);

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
        Retailers as named in your documents and draft orders. Names are matched exactly (ignoring capitals and spaces); there is no retailer
        master list or Diamond party code yet.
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
      {retailers !== null && retailers.length > 0 && (
        <div className="table-scroll">
          <table className="grid list-table">
            <thead>
              <tr>
                <th>Retailer</th>
                <th className="num">Draft orders</th>
                <th className="num">Documents in review</th>
                <th>Last activity</th>
              </tr>
            </thead>
            <tbody>
              {retailers.map((r) => (
                <tr key={r.key}>
                  <td>
                    <Link href={`/retailers/${encodeURIComponent(r.key)}`}>{r.name}</Link>
                  </td>
                  <td className="num">{r.orders.length}</td>
                  <td className="num">{r.pending.length}</td>
                  <td>{new Date(r.lastActivity).toLocaleString("en-IN")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
