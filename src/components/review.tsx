"use client";

import Link from "next/link";
import { createContext, useContext, useState } from "react";
import type { ProposedAction } from "@/domain/orders";
import type { ReviewOp } from "@/domain/review";
import type { LineComparison, Field, FieldSnapshot, Issue, OrderDraft, Presence, ProductRow, RetailerGroup, ReviewState, RowFieldKey } from "@/domain/types";
import { formatDate } from "./api";
import { ListeningButton } from "./listening-button";
import type { FeedbackCell, FeedbackCells } from "./row-feedback";

export type RunOp = (op: ReviewOp) => Promise<void>;

export const fieldAnchor = (ownerId: string, field?: string) => `f-${ownerId}${field ? `-${field}` : ""}`;

const STATUS_OPTIONS: { value: Presence; label: string }[] = [
  { value: "present", label: "Value" },
  { value: "missing", label: "Missing" },
  { value: "not_applicable", label: "Not applicable" },
];

/**
 * A single cell the agent is changing (D-093). `proposed` is waiting for a decision, `working` is being saved, and `saved` and
 * `reverted` mean the server has answered. Keyed by the cell's own id (`fieldAnchor`), which is built from stable ids.
 */
export interface AgentCellMark {
  state: "proposed" | "working" | "saved" | "reverted";
  transition?: { before: string; after: string };
}
export const AgentCells = createContext<ReadonlyMap<string, AgentCellMark> | null>(null);

/** Until the server has saved the change the table's own value stays the original, and the new one is shown beside it as proposed. */
function AgentValue({ value, mark }: { value: React.ReactNode; mark?: AgentCellMark }) {
  const t = mark?.transition;
  if (!mark || !t) return <>{value}</>;
  const waiting = mark.state === "proposed" || mark.state === "working";
  return (
    <>
      <span className="agent-was">{waiting ? value : t.before}</span>
      <span className="agent-arrow" aria-hidden="true">→</span>
      <span className="agent-next">{waiting ? t.after : value}</span>
    </>
  );
}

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
  const mark = useContext(AgentCells)?.get(id);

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
    <div className={`cell ${cls}`} id={id} data-agent-cell={mark?.state}>
      <button
        className="cell-value"
        onClick={open}
        disabled={disabled}
        aria-label={`Edit ${label}${field.status === "present" ? `: ${field.value}` : `, currently ${field.status.replace("_", " ")}`}`}
      >
        <AgentValue mark={mark} value={field.status === "present" ? String(field.value) : field.status === "unclear" ? <span className="raw">{field.raw ?? "?"}</span> : "—"} />
      </button>
      {field.status === "unclear" && <span className="tag unclear">UNCLEAR</span>}
      {field.status === "missing" && <span className={`tag missing`}>{required ? "MISSING" : "not written"}</span>}
      {field.status === "not_applicable" && <span className="tag na">N/A</span>}
      {/* Provenance: only exceptions carry a visible tag, so values sit on one line as in the Figma table. */}
      {field.status !== "missing" &&
        (field.source === "manual" ? (
          <span className="tag manual" title="Set by you">EDITED</span>
        ) : (
          <span className="visually-hidden">(read from the document)</span>
        ))}
      {issues.filter((i) => i.severity === "warning").map((i) => (
        <span key={i.code} className="tag unclear" style={{ color: "var(--warning)", borderColor: "#e0b000" }} title={i.message}>CHECK</span>
      ))}
    </div>
  );
}

/** `header` is Figma 442:2's wording as drawn (D-061); `spoken`, when set, is what screen readers announce instead. */
/** A line while the agent works on it (D-088, D-090): the state names what is really happening to that line. */
export type AgentRowState = "pending" | "current" | "done" | "removing" | "found" | "dim";

export const ROW_COLUMNS: { key: RowFieldKey; label: string; header: string; spoken?: string; required: boolean; num?: boolean }[] = [
  { key: "productName", label: "Product / item description", header: "Item name", required: true },
  { key: "quantity", label: "Qty", header: "Quality", spoken: "Quantity", required: true, num: true },
  { key: "unit", label: "Unit", header: "Units", required: true },
  { key: "rate", label: "Selling rate", header: "Selling rate", required: false, num: true },
  { key: "discountOrScheme", label: "Discount / scheme", header: "Discount schema", spoken: "Discount or scheme", required: false },
];

/**
 * Column widths from the Figma column dividers (442:108…442:167: lines at 173, 317,
 * 467, 642 and 870 px of a 1165 px table). The row actions, which the design does not
 * draw, get a narrow last column (64 px) so the table (1119 px) fits beside the sidebar at
 * 1440 px even with a vertical scrollbar (1440 − 292 − 15 = 1133; OPEN-Q50). The six Figma
 * columns are unchanged.
 */
/**
 * A button or menu action whose failure the page already shows (error banner, reload on conflict):
 * the rejection is handled here so it does not surface as an unhandled promise rejection. Field
 * editors await `run` themselves to show the error next to the field.
 */
function fire(run: (op: ReviewOp) => Promise<void>, op: ReviewOp) {
  run(op).catch(() => undefined);
}

export const COL_WIDTHS = [173, 144, 150, 175, 228, 185, 64];
const TABLE_WIDTH = COL_WIDTHS.reduce((a, b) => a + b, 0);

/**
 * Row-change feedback [Figma 592:32, D-055]: `pending` cells are targeted by an undecided proposal
 * (outlined); `applied` cells were just changed by a proposal the server confirmed as saved (the
 * green sweep plays once). Only the item cell and the changed value's cell are marked.
 */
export interface RowFeedback {
  pending: FeedbackCells;
  applied: FeedbackCells;
  /** Changes with each applied proposal so the sweep replays on the same row. */
  appliedKey: number;
  /** Cells the conversational assistant points out, e.g. missing information (D-075). */
  attention?: FeedbackCells;
}

/** One retailer's lines as the Figma item table [442:29 header bar, 442:38 body]. */
/** New, changed or already on record: how this line compares with the retailer's earlier records (D-083). */
function ComparisonTag({ comparison: c }: { comparison?: LineComparison }) {
  if (!c) return null;
  if (c.kind === "new") return <span className="tag fresh">NEW</span>;
  if (c.kind === "same") return <span className="tag same" title={`Same as ${c.documentName}`}>SAME</span>;
  if (c.kind === "similar") return <span className="tag unclear" title={`Looks like ${c.name} on this retailer's records`}>SIMILAR</span>;
  const was = [c.quantity && `qty ${c.quantity.before}`, c.rate && `rate ${c.rate.before}`].filter(Boolean).join(", ");
  return <span className="tag changed" title={`Earlier, on ${c.documentName}`}>WAS {was}</span>;
}

function RowsTable({
  context,
  rows,
  groups,
  issues,
  disabled,
  run,
  delivery,
  feedback,
  activeRowId,
  readOnly = false,
  comparisons,
  agentRows,
  itemMarker = true,
}: {
  /** The green dot before each product name; Retailers shows the name alone. */
  itemMarker?: boolean;
  /** How each line compares with the retailer's earlier records (D-083). */
  comparisons?: Record<string, LineComparison>;
  /** Prefix that makes every control's accessible name unique on the page. */
  context: string;
  rows: ProductRow[];
  groups: RetailerGroup[];
  issues: Issue[];
  disabled: boolean;
  run: RunOp;
  /** The retailer's delivery date / instructions (stored once per retailer), shown on its first line. */
  delivery?: React.ReactNode;
  feedback?: RowFeedback;
  activeRowId?: string | null;
  readOnly?: boolean;
  agentRows?: ReadonlyMap<string, AgentRowState>;
}) {
  // A waiting proposal is the current state of its cells: its outline replaces an earlier sweep there.
  const fbClass = (rowId: string, cell: FeedbackCell) =>
    feedback?.pending.get(rowId)?.has(cell) ? "fb-pending" : feedback?.applied.get(rowId)?.has(cell) ? "fb-applied" : feedback?.attention?.get(rowId)?.has(cell) ? "fb-attention" : "";
  if (rows.length === 0) {
    return (
      <>
        {delivery && <div className="small" style={{ marginBottom: 8 }}><span className="lbl">Delivery date: </span>{delivery}</div>}
        <p className="muted small">No product rows.</p>
      </>
    );
  }
  return (
    <div className="table-scroll">
      {/* Exactly the columns' width: stretching to the page would move the Figma column positions. */}
      <table className="items" style={{ width: TABLE_WIDTH, minWidth: TABLE_WIDTH }}>
        <colgroup>
          {COL_WIDTHS.map((w, i) => <col key={i} style={{ width: w }} />)}
        </colgroup>
        <thead>
          <tr>
            {ROW_COLUMNS.map((c) => (
              <th key={c.key} scope="col" aria-label={c.spoken}>{c.header}</th>
            ))}
            <th scope="col" className="left">Delivery date</th>
            <th scope="col"><span className="visually-hidden">Retailer and actions</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr
              key={feedback?.applied.has(row.id) ? `${row.id}@${feedback.appliedKey}` : row.id}
              data-row-id={row.id} // which line the voice assistant's "this product" refers to
              data-agent={agentRows?.get(row.id)}
              className={activeRowId === row.id ? "working-row" : undefined}
            >
              {ROW_COLUMNS.map((c, ci) => {
                const cell = (
                  <FieldCell
                    id={fieldAnchor(row.id, c.key)}
                    label={`${context}, row ${i + 1}, ${c.label}`}
                    field={row[c.key]}
                    required={c.required}
                    disabled={disabled}
                    issues={issues.filter((x) => x.rowId === row.id && x.field === c.key)}
                    onSave={(status, value) => run({ op: "set_row_field", rowId: row.id, field: c.key, status, value })}
                  />
                );
                return (
                  <td key={c.key} className={[ci > 0 ? "divided" : "", fbClass(row.id, c.key)].filter(Boolean).join(" ") || undefined}>
                    {ci === 0 ? (
                      <div className="item">
                        {itemMarker && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src="/figma/dot.png" alt="" width={12} height={12} />
                        )}
                        {cell}
                        <ComparisonTag comparison={comparisons?.[row.id]} />
                      </div>
                    ) : (
                      cell
                    )}
                  </td>
                );
              })}
              <td className={["divided left", i === 0 ? fbClass(row.id, "delivery") : ""].filter(Boolean).join(" ")}>{i === 0 ? delivery : null}</td>
              <td className="row-actions">
                {/* Not in Figma: one control for the line's move/delete actions, so a row stays 35px tall.
                    Both still become server proposals that the employee confirms (D-021). */}
                {!readOnly && (
                  <select
                    aria-label={`${context}, row ${i + 1}, line actions`}
                    value=""
                    disabled={disabled}
                    onChange={(e) => {
                      const choice = e.target.value;
                      if (choice === "delete") fire(run, { op: "delete_row", rowId: row.id });
                      else if (choice) fire(run, { op: "move_row", rowId: row.id, toGroupId: choice === "unassigned" ? null : choice.slice(3) });
                    }}
                  >
                    <option value="">Line…</option>
                    <optgroup label="Move to">
                      {groups.filter((g) => g.id !== row.groupId).map((g) => (
                        <option key={g.id} value={`to:${g.id}`}>{g.retailerName.value ?? `Retailer ${groups.indexOf(g) + 1} (no name)`}</option>
                      ))}
                      {row.groupId !== null && <option value="unassigned">Unassigned</option>}
                    </optgroup>
                    <option value="delete">Delete line</option>
                  </select>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReviewEditor({
  review,
  issues,
  disabled,
  run,
  feedback,
  activeGroupId,
  attentionGroupIds,
  workingText = (retailer) => `The assistant is working on ${retailer}`,
  activeRowId,
  readOnly = false,
  agentRows,
  itemMarker = true,
}: {
  review: ReviewState;
  issues: Issue[];
  disabled: boolean;
  run: RunOp;
  feedback?: RowFeedback;
  /** The retailer the conversational assistant is working on (D-075): marked, with a status line. */
  activeGroupId?: string | null;
  /** Retailers whose name the assistant points out as missing (D-075). */
  attentionGroupIds?: ReadonlySet<string>;
  /** The "working on" line in the conversation's language (D-076); English when absent. */
  workingText?: (retailer: string) => string;
  /** The line the assistant is working on (D-078): highlighted in its retailer's table. */
  activeRowId?: string | null;
  /** Voice-first screen (D-078): the tables only show the data; changes are made by voice, with confirmation. */
  readOnly?: boolean;
  /** The agent's work over the lines (D-088, D-090). */
  agentRows?: ReadonlyMap<string, AgentRowState>;
  /** The green dot before each product name; Retailers leaves it out (D-104). */
  itemMarker?: boolean;
}) {
  if (readOnly) disabled = true;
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
            <RowsTable context="Unassigned" rows={unassigned} groups={review.groups} issues={issues} disabled={disabled} run={run} comparisons={review.understanding?.comparisons} feedback={feedback} activeRowId={activeRowId} readOnly={readOnly} agentRows={agentRows} itemMarker={itemMarker} />
          </div>
        </div>
      )}

      {review.groups.map((g, gi) => {
        const groupIssues = issues.filter((i) => i.groupId === g.id && !i.rowId);
        const delivery = (
          <FieldCell
            id={fieldAnchor(g.id, "deliveryOrInstructions")}
            label={`Delivery date or instructions for retailer ${gi + 1}`}
            field={g.deliveryOrInstructions}
            required={false}
            disabled={disabled}
            issues={groupIssues.filter((i) => i.field === "deliveryOrInstructions")}
            onSave={(status, value) => run({ op: "set_group_field", groupId: g.id, field: "deliveryOrInstructions", status, value })}
          />
        );
        return (
          <section
            key={g.id}
            data-group-id={g.id}
            className={["group", activeGroupId === g.id ? "working" : "", attentionGroupIds?.has(g.id) ? "attention" : ""].filter(Boolean).join(" ")}
            aria-label={`Retailer ${gi + 1}`}
            id={fieldAnchor(g.id)}
          >
            {activeGroupId === g.id && (
              <p className="working-note" role="status">
                <span className="convo-dot" aria-hidden="true" /> {workingText(g.retailerName.value ?? "this retailer")}
              </p>
            )}
            <div className="group-head">
              {/* [Figma 442:26] store icon + "Retailer / Kirana store name" title, here the retailer's (editable) name. */}
              <div className="page-title">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/figma/online-shop.png" alt="" width={24} height={24} />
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
              {!readOnly && (
                <div style={{ marginLeft: "auto" }}>
                  <button className="btn link" disabled={disabled} onClick={() => fire(run, { op: "delete_group", groupId: g.id })}>
                    Remove retailer
                  </button>
                </div>
              )}
            </div>
            <div className="group-body">
              <RowsTable
                context={`Retailer ${gi + 1}`}
                rows={review.rows.filter((r) => r.groupId === g.id)}
                groups={review.groups}
                issues={issues}
                disabled={disabled}
                run={run}
                delivery={delivery}
                comparisons={review.understanding?.comparisons}
                feedback={feedback}
                activeRowId={activeRowId}
                readOnly={readOnly}
                agentRows={agentRows}
                itemMarker={itemMarker}
              />
              {!readOnly && (
                <button className="btn" disabled={disabled} onClick={() => fire(run, { op: "add_row", groupId: g.id })}>
                  + Add product row
                </button>
              )}
            </div>
          </section>
        );
      })}
      {!readOnly && <button className="btn" disabled={disabled} onClick={() => fire(run, { op: "add_group" })}>+ Add retailer</button>}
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
  blockedReason,
  assistant,
}: {
  /**
   * Retailers (D-104): one Assistant button that opens the microphone where it stands, then the same panel as the Voice
   * Assistant page. Approval, correction and cancelling move under it, into "Review and approve".
   */
  assistant?: { open: boolean; canClose: boolean; onToggle: () => void; panel: React.ReactNode };
  proposed: ProposedAction;
  busy: boolean;
  /** When set, approval waits (e.g. a proposed change is still undecided); shown to the user. */
  blockedReason?: string;
  onApprove: () => void;
  onCancel: () => void;
  onRequestCorrection: () => void;
  correcting: boolean;
}) {
  const orderActions = (
    <>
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
        <button className="btn primary" disabled={!proposed.canConfirm || busy || Boolean(blockedReason)} onClick={onApprove}>
          {busy ? "Working…" : "Approve & populate"}
        </button>
        <button className="btn" disabled={busy} onClick={onRequestCorrection}>Request correction</button>
        <button className="btn danger" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
      {!proposed.canConfirm && (
        <p className="small muted">Approve is available once every item under &ldquo;Needs your input&rdquo; is resolved.</p>
      )}
      {proposed.canConfirm && blockedReason && <p className="small muted">{blockedReason}</p>}
    </>
  );

  if (!assistant) {
    return (
      <section className="panel agent" aria-labelledby="agent-h" aria-live="polite">
        <div className="agent-head">
          <h2 id="agent-h">Assistant</h2>
        </div>
        {orderActions}
      </section>
    );
  }

  const readiness = !proposed.canConfirm ? "Needs your input first" : blockedReason ? "Decide on the proposed changes first" : "Ready to approve";
  return (
    <section className="panel agent agent-unified" aria-labelledby="agent-h">
      <h2 id="agent-h" className="visually-hidden">Assistant</h2>
      {assistant.open ? (
        <div className="agent-voice open">
          {assistant.panel}
          <button type="button" className="btn link agent-close" disabled={!assistant.canClose} onClick={assistant.onToggle}>
            Close assistant
          </button>
        </div>
      ) : (
        <div className="agent-voice">
          {/* Nothing voice-related is loaded or asked of the browser before this is pressed (D-097). */}
          <ListeningButton label="Assistant" recording={false} held={false} disabled={false} unavailable={false} actionLabel="" expanded={false} onClick={assistant.onToggle} />
        </div>
      )}
      <details className="agent-more" open={correcting || undefined}>
        <summary>
          Review and approve <span className="small muted agent-readiness" aria-live="polite">· {readiness}</span>
        </summary>
        <div className="agent-more-body">{orderActions}</div>
      </details>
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
export function OrderForms({ orders, linkToOrder = false }: { orders: OrderDraft[]; linkToOrder?: boolean }) {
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
              {linkToOrder && (
                <>
                  {" "}
                  <Link href={`/orders/${o.id}`} className="small">Open draft and its history</Link>
                </>
              )}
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
