"use client";

import Link from "next/link";
import { use, useEffect, useState } from "react";
import { ActivityPanel } from "@/components/activity";
import { api, type ApiError } from "@/components/api";
import { ErrorNote } from "@/components/assistant";
import { OrderForms } from "@/components/review";
import type { AuditEvent, OrderDraft } from "@/domain/types";
import { RECORDS_HREF, recordHref } from "@/components/opening";

/**
 * One draft order with the history of how its lines were reviewed (read-only:
 * approved drafts are not editable, OPEN-Q33).
 */
export default function OrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = use(params);
  const [data, setData] = useState<{ order: OrderDraft; audit: AuditEvent[] } | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);

  useEffect(() => {
    api<{ order: OrderDraft; audit: AuditEvent[] }>(`/api/orders/${orderId}`).then(setData, (e: ApiError) => setError({ message: e.message, code: e.code }));
  }, [orderId]);

  if (!data) {
    return (
      <>
        <p className="small"><Link href={RECORDS_HREF}>← Records</Link></p>
        {error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>}
      </>
    );
  }
  const { order, audit } = data;
  return (
    <>
      <p className="small">
        <Link href={RECORDS_HREF}>← Records</Link> · <Link href={recordHref(order.batchId)}>← Source document</Link>
      </p>
      <h1 className="page-title">Draft order for {order.header.partyName}</h1>
      <p className="small muted">Read-only: approved drafts cannot be edited in this application.</p>
      <OrderForms orders={[order]} />
      <ActivityPanel events={audit} title="History of this draft" />
    </>
  );
}
