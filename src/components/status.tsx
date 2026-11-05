"use client";

import Link from "next/link";
import { useState } from "react";
import type { BatchStatus } from "@/domain/types";
import { STATUS_LABEL } from "./api";
import { NEEDS_ATTENTION, NEXT_STEP, lifecycleSteps } from "./workflow";
import { documentHref } from "./opening";

export interface BatchSummary {
  id: string;
  createdAt: string;
  updatedAt?: string;
  status: string;
  originalName: string;
  demo: boolean;
  retailerCount: number;
  rowCount: number;
  /** Problems that block approval (in review only); absent from older servers. */
  blockingCount?: number;
}

/** Where the document stands in review (D-072): to fix, ready to approve, approved, or nothing to review yet. */
export function reviewStatus(b: Pick<BatchSummary, "status" | "blockingCount">): string {
  if (b.status === "populated") return "Approved — draft orders created";
  if (b.status !== "in_review") return "—";
  const n = b.blockingCount ?? 0;
  return n > 0 ? `${n} to fix before approval` : "Ready to approve";
}

export type Filter = "attention" | "all" | BatchStatus;
const FILTER_ORDER: BatchStatus[] = ["in_review", "extraction_failed", "uploaded", "extracting", "populated", "cancelled"];

/**
 * The organisation's uploaded documents, filterable by status (as reported by
 * GET /api/batches). Selecting a row opens that document's workspace in Records (D-072).
 */
export function DocumentList({ batches, initialFilter }: { batches: BatchSummary[]; initialFilter?: Filter }) {
  const attention = batches.filter((b) => NEEDS_ATTENTION.has(b.status)).length;
  // `initialFilter` comes from the address (?filter=…), e.g. after "show documents that need review" (D-046).
  const [filter, setFilter] = useState<Filter>(initialFilter ?? (attention > 0 ? "attention" : "all"));
  const count = (s: string) => batches.filter((b) => b.status === s).length;
  const shown = batches.filter((b) => (filter === "all" ? true : filter === "attention" ? NEEDS_ATTENTION.has(b.status) : b.status === filter));

  const options: { value: Filter; label: string }[] = [
    { value: "attention", label: `Needs action (${attention})` },
    { value: "all", label: `All (${batches.length})` },
    ...FILTER_ORDER.filter((s) => count(s) > 0).map((s) => ({ value: s, label: `${STATUS_LABEL[s]} (${count(s)})` })),
  ];

  return (
    <>
      <div className="filters" role="group" aria-label="Filter documents by status">
        {options.map((o) => (
          <button key={o.value} className={`btn chip${filter === o.value ? " active" : ""}`} aria-pressed={filter === o.value} onClick={() => setFilter(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="muted">No documents in this view.</p>
      ) : (
        <div className="table-scroll">
          <table className="grid list-table">
            <thead>
              <tr>
                <th>Uploaded</th>
                <th>File</th>
                <th>Status</th>
                <th>Review</th>
                <th>Next step</th>
                <th className="num">Retailers</th>
                <th className="num">Product lines</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((b) => (
                <tr key={b.id}>
                  <td>{new Date(b.createdAt).toLocaleString("en-IN")}</td>
                  <td>
                    <Link href={documentHref(b.id)}>{b.originalName}</Link>
                  </td>
                  <td>
                    <span className={`badge ${b.status}`}>{STATUS_LABEL[b.status] ?? b.status}</span>{" "}
                    {b.demo && <span className="badge demo">DEMO DATA</span>}
                  </td>
                  <td className="small">{reviewStatus(b)}</td>
                  <td className="small">{NEXT_STEP[b.status as BatchStatus] ?? ""}</td>
                  <td className="num">{b.retailerCount}</td>
                  <td className="num">{b.rowCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

const STEP_MARK = { done: "✓", current: "●", failed: "✕", todo: "○", skipped: "–" } as const;
const STEP_TEXT = { done: "done", current: "in progress", failed: "stopped", todo: "not started", skipped: "skipped" } as const;

/** Upload → read → review → drafts, from the server-reported status only. */
export function StatusStepper({ status, manual }: { status: BatchStatus; manual: boolean }) {
  return (
    <ol className="stepper" aria-label="Processing status">
      {lifecycleSteps(status, { manual }).map((s) => (
        <li key={s.key} className={`step ${s.state}`} aria-current={s.state === "current" ? "step" : undefined}>
          <span aria-hidden="true">{STEP_MARK[s.state]}</span> {s.label}
          <span className="visually-hidden"> ({STEP_TEXT[s.state]})</span>
        </li>
      ))}
    </ol>
  );
}
