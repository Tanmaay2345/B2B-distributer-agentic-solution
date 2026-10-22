"use client";

import { useState } from "react";
import type { ProposedAction } from "@/domain/orders";
import type { ReviewOp } from "@/domain/review";
import type { Field, FieldSnapshot, Issue, OrderDraft, Presence, ProductRow, RetailerGroup, ReviewState, RowFieldKey } from "@/domain/types";
import { formatDate } from "./api";

export type RunOp = (op: ReviewOp) => Promise<void>;

export const fieldAnchor = (ownerId: string, field?: string) => `f-${ownerId}${field ? `-${field}` : ""}`;

const STATUS_OPTIONS: { value: Presence; label: string }[] = [
  { value: "present", label: "Value" },
  { value: "missing", label: "Missing" },
  { value: "not_applicable", label: "Not applicable" },
];

/** One editable value with its presence state and provenance (DESIGN.md §D.1). */
export function FieldCell({
  id,
  label,
  field,
  required,
  issues,
  disabled,
  onSave,
}: {
  id: string;
  label: string;
  field: Field<string | number>;
  required: boolean;
  issues: Issue[];
  disabled: boolean;
  onSave: (status: Presence, value: string | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<Presence>("present");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function open() {
    // Opening a missing/unclear field means the user wants to enter a value (P-002).
    setStatus(field.status === "not_applicable" ? "not_applicable" : "present");
    // Never pre-fill a partial reading: typing would append to it and silently create a wrong value (P-009).
    setValue(field.value !== null ? String(field.value) : "");
    setError(null);
    setEditing(true);
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await onSave(status, status === "present" ? value : null);
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <div className="editor" id={id} onKeyDown={(e) => e.key === "Escape" && setEditing(false)}>
        <select aria-label={`${label} status`} value={status} onChange={(e) => setStatus(e.target.value as Presence)}>
          {STATUS_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        {status === "present" && (
          <input
            aria-label={label}
            autoFocus
            value={value}
            placeholder={field.status === "unclear" && field.raw ? `AI read: ${field.raw}` : undefined}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && save()}
          />
        )}
        <button className="btn primary" onClick={save} disabled={saving}>Save</button>
        <button className="btn" onClick={() => setEditing(false)}>Cancel</button>
        {error && <span className="err" role="alert">{error}</span>}
      </div>
    );
  }

  const blocking = issues.some((i) => i.severity === "blocking");
  const cls = field.status === "unclear" || (blocking && field.status !== "present") ? "status-unclear" : "";
  return (
    <div className={`cell ${cls}`} id={id}>
      <button
        className="cell-value"
        onClick={open}
        disabled={disabled}
        aria-label={`Edit ${label}${field.status === "present" ? `: ${field.value}` : `, currently ${field.status.replace("_", " ")}`}`}
      >
        {field.status === "present" ? String(field.value) : field.status === "unclear" ? <span className="raw">{field.raw ?? "?"}</span> : "—"}
      </button>
      {field.status === "unclear" && <span className="tag unclear">UNCLEAR</span>}
      {field.status === "missing" && <span className={`tag missing`}>{required ? "MISSING" : "not written"}</span>}
      {field.status === "not_applicable" && <span className="tag na">N/A</span>}
      {field.status !== "missing" && (
        <span className={`tag ${field.source === "manual" ? "manual" : "ai"}`} title={field.source === "manual" ? "Set by you" : "Read from the document by AI"}>
          {field.source === "manual" ? "EDITED" : "AI"}
        </span>
      )}
      {issues.filter((i) => i.severity === "warning").map((i) => (
        <span key={i.code} className="tag unclear" style={{ color: "var(--warning)", borderColor: "#e0b000" }} title={i.message}>CHECK</span>
      ))}
    </div>
  );
}

const ROW_COLUMNS: { key: RowFieldKey; label: string; required: boolean; num?: boolean }[] = [
  { key: "productName", label: "Product / item description", required: true },
  { key: "quantity", label: "Qty", required: true, num: true },
  { key: "unit", label: "Unit", required: true },
  { key: "rate", label: "Selling rate", required: false, num: true },
  { key: "discountOrScheme", label: "Discount / scheme", required: false },
];

function RowsTable({
  context,
  rows,
  groups,
  issues,
  disabled,
  run,
}: {
  /** Prefix that makes every control's accessible name unique on the page. */
  context: string;
  rows: ProductRow[];
  groups: RetailerGroup[];
  issues: Issue[];
  disabled: boolean;
  run: RunOp;
}) {
  if (rows.length === 0) return <p className="muted small">No product rows.</p>;
  return (
    <table className="grid">
      <thead>
        <tr>
          <th>S.No.</th>
          {ROW_COLUMNS.map((c) => (
            <th key={c.key} className={c.num ? "num" : undefined}>{c.label}</th>
          ))}
          <th>Retailer</th>
          <th><span className="visually-hidden">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={row.id} data-row-id={row.id}>
            <td>{i + 1}</td>
            {ROW_COLUMNS.map((c) => (
              <td key={c.key}>
                <FieldCell
                  id={fieldAnchor(row.id, c.key)}
                  label={`${context}, row ${i + 1}, ${c.label}`}
                  field={row[c.key]}
                  required={c.required}
                  disabled={disabled}
                  issues={issues.filter((x) => x.rowId === row.id && x.field === c.key)}
                  onSave={(status, value) => run({ op: "set_row_field", rowId: row.id, field: c.key, status, value })}
                />
              </td>
            ))}
            <td>
              <select
                aria-label={`${context}, row ${i + 1}, retailer`}
                value={row.groupId ?? ""}
                disabled={disabled}
                onChange={(e) => run({ op: "move_row", rowId: row.id, toGroupId: e.target.value || null })}
              >
                <option value="">— Unassigned —</option>
                {groups.map((g, gi) => (
                  <option key={g.id} value={g.id}>{g.retailerName.value ?? `Retailer ${gi + 1} (no name)`}</option>
                ))}
              </select>
            </td>
            <td>
              <button className="btn link" disabled={disabled} aria-label={`${context}, row ${i + 1}, delete`} onClick={() => run({ op: "delete_row", rowId: row.id })}>
                Delete
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ReviewEditor({ review, issues, disabled, run }: { review: ReviewState; issues: Issue[]; disabled: boolean; run: RunOp }) {
  const unassigned = review.rows.filter((r) => r.groupId === null);
  return (
    <div>
      {unassigned.length > 0 && (
        <div className="group unassigned" id={fieldAnchor("unassigned")}>
          <div className="group-head">
            <strong>Not linked to a retailer ({unassigned.length})</strong>
            <span className="small">
              The document does not make clear which Kirana store these products belong to. Choose the retailer for each row.
            </span>
          </div>
          <div className="group-body">
            <RowsTable context="Unassigned" rows={unassigned} groups={review.groups} issues={issues} disabled={disabled} run={run} />
          </div>
        </div>
      )}

      {review.groups.map((g, gi) => {
        const groupIssues = issues.filter((i) => i.groupId === g.id && !i.rowId);
        return (
          <section key={g.id} className="group" aria-label={`Retailer ${gi + 1}`} id={fieldAnchor(g.id)}>
            <div className="group-head">
              <div>
                <div className="lbl small">Retailer {gi + 1} / Kirana store</div>
                <FieldCell
                  id={fieldAnchor(g.id, "retailerName")}
                  label={`Retailer ${gi + 1} name`}
                  field={g.retailerName}
                  required
                  disabled={disabled}
                  issues={groupIssues.filter((i) => i.field === "retailerName")}
                  onSave={(status, value) => run({ op: "set_group_field", groupId: g.id, field: "retailerName", status, value })}
                />
              </div>
              <div>
                <div className="lbl small">Delivery date / instructions</div>
                <FieldCell
                  id={fieldAnchor(g.id, "deliveryOrInstructions")}
                  label={`Delivery date or instructions for retailer ${gi + 1}`}
                  field={g.deliveryOrInstructions}
                  required={false}
                  disabled={disabled}
                  issues={groupIssues.filter((i) => i.field === "deliveryOrInstructions")}
                  onSave={(status, value) => run({ op: "set_group_field", groupId: g.id, field: "deliveryOrInstructions", status, value })}
                />
              </div>
              <div style={{ marginLeft: "auto" }}>
                <button className="btn link" disabled={disabled} onClick={() => run({ op: "delete_group", groupId: g.id })}>
                  Remove retailer
                </button>
              </div>
            </div>
            <div className="group-body">
              <RowsTable context={`Retailer ${gi + 1}`} rows={review.rows.filter((r) => r.groupId === g.id)} groups={review.groups} issues={issues} disabled={disabled} run={run} />
              <button className="btn" style={{ marginTop: 6 }} disabled={disabled} onClick={() => run({ op: "add_row", groupId: g.id })}>
                + Add product row
              </button>
            </div>
          </section>
        );
      })}
      <button className="btn" disabled={disabled} onClick={() => run({ op: "add_group" })}>+ Add retailer</button>
    </div>
  );
}

export function IssuesPanel({ issues }: { issues: Issue[] }) {
  const blocking = issues.filter((i) => i.severity === "blocking");
  const warnings = issues.filter((i) => i.severity === "warning");
  const jump = (i: Issue) => {
    const id = i.rowId ? fieldAnchor(i.rowId, i.field) : i.groupId ? fieldAnchor(i.groupId, i.field) : i.code === "UNASSIGNED_ROWS" ? fieldAnchor("unassigned") : null;
    const el = id ? document.getElementById(id) : null;
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    (el?.querySelector("button, select, input") as HTMLElement | null)?.focus();
  };
  if (issues.length === 0) return <div className="banner ok">No issues found. Everything required has a value.</div>;
  return (
    <section className="panel" aria-labelledby="issues-h">
      <h2 id="issues-h">Needs your input ({blocking.length})  ·  Warnings ({warnings.length})</h2>
      <ul className="issues small">
        {[...blocking, ...warnings].map((i, n) => (
          <li key={n} className={i.severity}>
            <span className="visually-hidden">{i.severity === "blocking" ? "Must fix:" : "Warning:"}</span>
            {i.message}{" "}
            <button className="btn link" onClick={() => jump(i)}>Go to field</button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Conversational confirmation (D-016). Message text comes from the backend's ProposedAction. */
export function AgentPanel({
  proposed,
  busy,
  onApprove,
  onCancel,
  onRequestCorrection,
  correcting,
}: {
  proposed: ProposedAction;
  busy: boolean;
  onApprove: () => void;
  onCancel: () => void;
  onRequestCorrection: () => void;
  correcting: boolean;
}) {
  return (
    <section className="panel agent" aria-labelledby="agent-h" aria-live="polite">
      <h2 id="agent-h">Assistant</h2>
      <div className="msg">{proposed.message}</div>
      {correcting && (
        <div className="msg">
          Sure. Click any value in the review table to correct it, or use &ldquo;Go to field&rdquo; in the list of issues. I re-check everything after each change.
        </div>
      )}
      {proposed.canConfirm && (
        <ul className="small">
          {proposed.orders.map((o) => (
            <li key={o.groupId}>
              Order for <strong>{o.retailerName}</strong>: {o.rowCount} product row{o.rowCount === 1 ? "" : "s"}
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button className="btn primary" disabled={!proposed.canConfirm || busy} onClick={onApprove}>
          {busy ? "Working…" : "Approve & populate"}
        </button>
        <button className="btn" disabled={busy} onClick={onRequestCorrection}>Request correction</button>
        <button className="btn danger" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
      {!proposed.canConfirm && (
        <p className="small muted">Approve is available once every item under &ldquo;Needs your input&rdquo; is resolved.</p>
      )}
    </section>
  );
}

const fmtNum = (n: number | null) => (n === null ? "" : n.toFixed(2));

/** "AI read: …" note shown next to a corrected value (traceability). */
function WasNote({ original }: { original?: FieldSnapshot }) {
  if (!original) return null;
  const text = original.status === "present" ? original.value : original.status === "unclear" ? `unclear "${original.raw ?? "?"}"` : original.status.replace("_", " ");
  return <div className="small muted" title="Originally extracted by AI, corrected during review">AI read: {text}</div>;
}

/**
 * Populated order-entry forms laid out like Diamond's Sale/Purchase screen
 * (header · item grid · footer). Labels are Diamond's as photographed (D-010);
 * the Sale/Invoice screen itself has not been seen yet (OPEN-Q15).
 */
export function OrderForms({ orders }: { orders: OrderDraft[] }) {
  return (
    <section aria-labelledby="orders-h">
      <h2 id="orders-h">Order-entry forms ({orders.length})</h2>
      <div className="banner warning" role="note">
        These are <strong>drafts in this application only</strong>. They have <strong>not</strong> been entered in Diamond Financial Accounting System.
        Item and party codes are not matched yet, and rates/taxes are calculated by Diamond.
      </div>
      {orders.map((o, idx) => (
        <article key={o.id} className="order-form" aria-label={`Order for ${o.header.partyName}`}>
          <div className="title">
            <span>Order entry (Diamond bill layout) — draft {idx + 1} of {orders.length}</span>
            <span>
              {o.source?.demo && <span className="badge demo">DEMO DATA</span>} <span className="badge populated">Draft</span>{" "}
              <span className="badge">Not entered in Diamond</span>
            </span>
          </div>
          {o.source && (
            <div className="zone small muted" aria-label="Source of this draft">
              Source: <strong>{o.source.documentName}</strong> (SHA-256 {o.source.documentSha256.slice(0, 12)}…) · reviewed revision{" "}
              {o.source.batchRevision} · approved {new Date(o.source.approvedAt).toLocaleString("en-IN")} · extraction:{" "}
              {o.source.extractionProvider ?? "manual"}
              {o.source.extractionModel ? ` (${o.source.extractionModel})` : ""} · {o.source.correctionCount} correction
              {o.source.correctionCount === 1 ? "" : "s"} during review
            </div>
          )}
          <div className="zone hdr-grid">
            <span className="lbl">Voucher Date</span><span className="val">{formatDate(o.header.voucherDate)}</span>
            <span className="lbl">Bill Date</span><span className="val empty">—</span>
            <span className="lbl">Voucher No.</span><span className="val empty">assigned by Diamond</span>
            <span className="lbl">Bill No.</span><span className="val empty">{o.header.billNo ?? "—"}</span>
            <span className="lbl">ID Code</span><span className="val empty">{o.header.idCode ?? "not matched"}</span>
            <span className="lbl">Party</span><span className="val">{o.header.partyName}<WasNote original={o.headerCorrections?.partyName} /></span>
          </div>
          <div className="zone">
            <table className="grid">
              <thead>
                <tr>
                  <th>S.No.</th><th>I Code</th><th>Item Name</th><th className="num">Qnty</th><th>Unit</th>
                  <th className="num">Rate</th><th className="num">Sc%</th><th className="num">Dsc %</th><th>Scheme / discount on slip</th><th>Source</th>
                </tr>
              </thead>
              <tbody>
                {o.lines.map((l) => {
                  const edited = Object.values(l.provenance).includes("manual");
                  return (
                    <tr key={l.sNo}>
                      <td>{l.sNo}</td>
                      <td className="muted small">{l.iCode ?? "not matched"}</td>
                      <td>{l.itemName}<WasNote original={l.corrections?.productName} /></td>
                      <td className="num">{l.qnty}<WasNote original={l.corrections?.quantity} /></td>
                      <td>{l.unit}<WasNote original={l.corrections?.unit} /></td>
                      <td className="num">{fmtNum(l.rate)}<WasNote original={l.corrections?.rate} /></td>
                      <td className="num">{fmtNum(l.scPct)}</td>
                      <td className="num">{fmtNum(l.dscPct)}</td>
                      <td>{l.slipDiscountText ?? ""}<WasNote original={l.corrections?.discountOrScheme} /></td>
                      <td><span className={`tag ${edited ? "manual" : "ai"}`}>{edited ? "AI + EDITED" : "AI"}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="zone">
            <span className="lbl">More Narration</span> <span>{o.header.narration ?? "—"}</span>
            <WasNote original={o.headerCorrections?.narration} />
          </div>
        </article>
      ))}
    </section>
  );
}
