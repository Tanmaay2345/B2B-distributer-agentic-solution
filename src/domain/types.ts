// Core domain types for Workflow 1 (sales document entry).
// Pure data only: no I/O. See DESIGN.md §B.0 and decisions D-013, D-015.

/** Presence state of every extracted value (D-013). */
export const PRESENCE_STATES = ["present", "unclear", "missing", "not_applicable"] as const;
export type Presence = (typeof PRESENCE_STATES)[number];

/** Who last set a value. */
export type FieldSource = "extracted" | "manual";

/** Serialisable copy of a field's content, used for audit trails. */
export interface FieldSnapshot {
  status: Presence;
  value: string | null;
  raw: string | null;
}

export interface Field<T> {
  status: Presence;
  /** Normalised value. Non-null only when status is "present". */
  value: T | null;
  /** What was literally read from the paper (kept for unclear values and audit). */
  raw: string | null;
  source: FieldSource;
  /** What extraction originally produced, kept once the field is corrected (traceability, G3). */
  original?: FieldSnapshot | null;
}

/** The seven provisional reference fields (DESIGN.md §B.0.2), split by level. */
export interface RetailerGroup {
  id: string;
  retailerName: Field<string>; // field 1
  deliveryOrInstructions: Field<string>; // field 7
}

export interface ProductRow {
  id: string;
  /** null = the document did not make clear which retailer this row belongs to. */
  groupId: string | null;
  productName: Field<string>; // field 2
  quantity: Field<number>; // field 3
  unit: Field<string>; // field 4
  rate: Field<number>; // field 5
  discountOrScheme: Field<string>; // field 6
}

export type GroupFieldKey = "retailerName" | "deliveryOrInstructions";
export type RowFieldKey = "productName" | "quantity" | "unit" | "rate" | "discountOrScheme";
export const NUMERIC_ROW_FIELDS: readonly RowFieldKey[] = ["quantity", "rate"];

export interface ReviewState {
  groups: RetailerGroup[];
  rows: ProductRow[];
  /** Free-text observations from extraction (e.g. "page 2 is torn"). */
  documentNotes: string[];
}

export type IssueSeverity = "blocking" | "warning";

export interface Issue {
  code: IssueCode;
  severity: IssueSeverity;
  message: string;
  groupId?: string;
  rowId?: string;
  field?: GroupFieldKey | RowFieldKey;
}

export type IssueCode =
  | "NO_CONTENT"
  | "UNASSIGNED_ROWS"
  | "RETAILER_NAME_MISSING"
  | "RETAILER_NAME_UNCLEAR"
  | "RETAILER_WITHOUT_PRODUCTS"
  | "POSSIBLE_DUPLICATE_RETAILER"
  | "PRODUCT_NAME_MISSING"
  | "PRODUCT_NAME_UNCLEAR"
  | "QUANTITY_MISSING"
  | "QUANTITY_UNCLEAR"
  | "QUANTITY_NOT_POSITIVE"
  | "QUANTITY_NOT_WHOLE"
  | "UNIT_MISSING"
  | "UNIT_UNCLEAR"
  | "UNIT_UNRECOGNISED"
  | "VALUE_UNCLEAR"
  | "RATE_NOT_POSITIVE"
  | "DUPLICATE_PRODUCT_ROW";

export type BatchStatus =
  | "uploaded"
  | "extracting"
  | "extraction_failed"
  | "in_review"
  | "populated"
  | "cancelled";

export interface StoredDocument {
  storageKey: string;
  originalName: string;
  mimeType: AllowedMimeType;
  sizeBytes: number;
  sha256: string;
}

export const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];

export interface ExtractionMeta {
  provider: string;
  model: string | null;
  /** True when canned demo data was used instead of reading the document. */
  demo: boolean;
  completedAt: string | null;
  error: string | null;
}

export interface EditLogEntry {
  at: string;
  revision: number;
  summary: string;
  /** "correction" = a change made during review; "system" = lifecycle events. Absent on entries written before v0.6. */
  kind?: "system" | "correction";
  /** Structured before/after for field corrections (G3). */
  change?: { targetId: string; field: string; before: FieldSnapshot; after: FieldSnapshot };
}

export interface Population {
  revision: number;
  populatedAt: string;
  orderIds: string[];
}

/** One uploaded salesperson document and everything derived from it. */
export interface Batch {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: BatchStatus;
  document: StoredDocument;
  extraction: ExtractionMeta | null;
  review: ReviewState | null;
  /** Increments on every change to `review`; confirmation is bound to a revision (D-015). */
  revision: number;
  edits: EditLogEntry[];
  population: Population | null;
}

/** Order-entry rows shaped after the Diamond screen (DESIGN.md §C.2; labels are hypotheses). */
export interface OrderLine {
  sNo: number;
  sourceRowId: string;
  /** Diamond item code. Unknown until product master matching exists. */
  iCode: string | null;
  itemName: string;
  qnty: number;
  unit: string;
  rate: number | null;
  /** Scheme % / Discount % are left blank: the slip text is not split automatically (no guessing). */
  scPct: number | null;
  dscPct: number | null;
  slipDiscountText: string | null;
  provenance: Record<RowFieldKey, FieldSource>;
  /** Originally extracted content of fields the employee corrected (traceability, G3). */
  corrections: Partial<Record<RowFieldKey, FieldSnapshot>>;
}

/** Where a draft came from (traceability principle, G2). */
export interface DraftSource {
  batchId: string;
  batchRevision: number;
  documentName: string;
  documentSha256: string;
  extractionProvider: string | null;
  extractionModel: string | null;
  /** True when the reviewed data started from canned demo/synthetic data, not a reading of a real document. */
  demo: boolean;
  approvedAt: string;
  correctionCount: number;
}

export interface OrderDraft {
  id: string;
  batchId: string;
  batchRevision: number;
  retailerGroupId: string;
  createdAt: string;
  source: DraftSource;
  /** Our application's state. "draft" only — nothing has been sent to Diamond. */
  status: "draft";
  /** Diamond hand-off is not implemented (D-004). */
  legacyStatus: "not_entered";
  header: {
    /** Diamond party code; unknown until retailer master matching exists. */
    idCode: string | null;
    partyName: string;
    voucherDate: string; // ISO date (YYYY-MM-DD); displayed DD/MM/YYYY
    billNo: string | null;
    narration: string | null;
  };
  /** Originally extracted content of corrected header fields (party name, narration). */
  headerCorrections: Partial<Record<"partyName" | "narration", FieldSnapshot>>;
  lines: OrderLine[];
}
