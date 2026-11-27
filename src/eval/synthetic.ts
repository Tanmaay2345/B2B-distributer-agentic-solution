import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ExtractionOutput } from "@/domain/extraction";

/**
 * Synthetic slip specifications (eval/synthetic/cases.json), shared with the
 * Python renderer. All names are fictional. A cell is a string (clearly written),
 * null (nothing written), {unclear: raw} (illegible) or {na: raw} (explicitly N/A).
 */
export type Cell = string | null | { unclear: string } | { na: string };

export interface CaseRow {
  product: Cell;
  qty: Cell;
  unit: Cell;
  rate: Cell;
  discount: Cell;
}

export interface SyntheticCase {
  id: string;
  description: string;
  font: string;
  retailers: { name: Cell; instructions: Cell; rows: CaseRow[] }[];
  unassigned: CaseRow[];
  /** Optional: the kind and date the document states (local browser tests of the invoice-date check). */
  documentType?: "order" | "invoice";
  documentDate?: string;
}

export const SYNTHETIC_DIR = path.join(/*turbopackIgnore: true*/ process.cwd(), "eval", "synthetic");

export function loadCases(dir = SYNTHETIC_DIR): SyntheticCase[] {
  return JSON.parse(readFileSync(path.join(dir, "cases.json"), "utf8")).cases;
}

export function imagePath(c: SyntheticCase, dir = SYNTHETIC_DIR): string {
  return path.join(dir, "images", `${c.id}.png`);
}

/**
 * The document file of a case in any set: images/<id>.png|jpg|jpeg|webp|pdf. Used for the
 * private real-document set (eval/private, git-ignored), whose photos are usually JPEG.
 */
export function documentPath(c: { id: string }, dir: string): string | null {
  for (const ext of ["png", "jpg", "jpeg", "webp", "pdf"]) {
    const p = path.join(dir, "images", `${c.id}.${ext}`);
    if (existsSync(p)) return p;
  }
  return null;
}

function field(cell: Cell) {
  if (cell === null) return { status: "missing" as const, value: null, raw: null };
  if (typeof cell === "string") return { status: "present" as const, value: cell, raw: cell };
  if ("unclear" in cell) return { status: "unclear" as const, value: null, raw: cell.unclear };
  return { status: "not_applicable" as const, value: null, raw: cell.na };
}

function row(r: CaseRow) {
  return {
    product_name: field(r.product),
    quantity: field(r.qty),
    unit: field(r.unit),
    selling_rate: field(r.rate),
    discount_or_scheme: field(r.discount),
  };
}

/** The correct transcription of a synthetic slip (its answer key). */
export function expectedOutput(c: SyntheticCase): ExtractionOutput {
  return {
    is_sales_document: true,
    document_type: c.documentType ?? "order",
    ...(c.documentDate ? { document_date: field(c.documentDate) } : {}),
    retailer_groups: c.retailers.map((r) => ({
      retailer_name: field(r.name),
      delivery_date_or_instructions: field(r.instructions),
      rows: r.rows.map(row),
    })),
    unassigned_rows: c.unassigned.map(row),
    document_notes: [],
  };
}
