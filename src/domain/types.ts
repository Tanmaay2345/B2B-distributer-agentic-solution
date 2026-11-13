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
  /** Store details exactly as written on this document, only when clearly legible (D-083). */
  details?: { address: string | null; phone: string | null };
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
  /** What was understood when the document was read (D-083). Absent on manual entry and on documents read earlier. */
  understanding?: DocumentUnderstanding;
}

/** Kinds of business document the reader tells apart (D-083). */
export const DOCUMENT_TYPES = ["order", "invoice", "delivery_note", "other"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/**
 * Where one retailer section of a document belongs (D-083). `known` and `new` come from a clearly legible name;
 * `needs_choice` is never assigned until a person answers, and blocks approval until then.
 */
export interface RetailerPlacement {
  groupId: string;
  decision: "known" | "new" | "needs_choice";
  reason: "similar" | "unclear" | "missing" | null;
  /** Retailers on record whose names look like this one. */
  candidates: string[];
  answered: boolean;
}

/** How a line compares with this retailer's earlier records. The earlier records themselves are never changed. */
export type LineComparison =
  | { kind: "new" }
  | { kind: "same"; documentName: string }
  | { kind: "differs"; documentName: string; quantity: { before: number | null; after: number | null } | null; rate: { before: number | null; after: number | null } | null }
  | { kind: "similar"; name: string };

export interface DocumentUnderstanding {
  documentType: DocumentType | null;
  documentDate: string | null;
  placements: RetailerPlacement[];
  /** By row id. A line a person later changed has no entry: the comparison no longer describes it. */
  comparisons: Record<string, LineComparison>;
  /** The retailers on record when the document was read: the choices offered when a name cannot be read. */
  knownRetailers: string[];
  /** An earlier document with exactly the same retailers and lines (a new photo of the same paper). */
  duplicateOf: { batchId: string; documentName: string } | null;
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
  | "QUANTITY_TOO_LARGE"
  | "RATE_TOO_LARGE"
  | "DUPLICATE_PRODUCT_ROW"
  | "RETAILER_NOT_CONFIRMED"
  | "SIMILAR_PRODUCT"
  | "POSSIBLE_DUPLICATE_DOCUMENT"
  /** D-119: the lines were read by the backup reader because the primary could not serve. */
  | "READ_BY_BACKUP_READER";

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
  /** While the document is read (`extracting`), the last step the server has really finished; after a failure, the step it had reached (D-109). */
  progress?: ReadingProgress;
  /**
   * The reading that holds the document (D-115): set when it is claimed. Every later step of that reading (progress,
   * result, failure) is refused once a newer claim has replaced it, so an old reading can never finish a new one.
   */
  claimId?: string;
  /**
   * D-119: the reading was answered by the backup reader because the primary could not serve (provider, model, why).
   * The review says so, so the person checking knows another reader produced these lines.
   */
  fallbackFrom?: { provider: string; model: string | null; category: string };
}

/**
 * Steps of a reading the server records as they happen (D-109), in order. Each is written only after it is true:
 * `received` when the reading is claimed, `reading` when the request to the reader is sent, `read` when its answer
 * has passed validation. Placing the lines under their retailers, checking them and saving them follow in one atomic
 * save, which is what turns the status to `in_review`: there is no step for them because nothing is saved before it.
 */
export type ReadingStage = "received" | "reading" | "read";
export const READING_STAGES: readonly ReadingStage[] = ["received", "reading", "read"];
export interface ReadingProgress {
  stage: ReadingStage;
  /** When this step was recorded. */
  at: string;
  /** When this reading was claimed: the page measures a slow reading from here, not from the latest step. */
  since: string;
}

export interface EditLogEntry {
  at: string;
  revision: number;
  summary: string;
  /** Machine-readable name of what happened (e.g. "set_row_field", "approved"). Absent before v1.0. */
  action?: string;
  /** "correction" = a change made during review; "system" = lifecycle events. Absent on entries written before v0.6. */
  kind?: "system" | "correction";
  /** Structured before/after for field corrections (G3). */
  change?: { targetId: string; field: string; before: FieldSnapshot; after: FieldSnapshot };
  /** Add/move/remove of a line or retailer (P-020). */
  structural?: { kind: "row" | "group"; id: string; before: unknown; after: unknown };
}

export interface Population {
  revision: number;
  populatedAt: string;
  orderIds: string[];
}

/** Who is making a request. Every record is owned by an organisation (distributor). */
export interface Actor {
  userId: string;
  orgId: string;
  /** The public Production demo workspace (D-064): synthetic organisation only, paid reading and voice refused. */
  demoWorkspace?: true;
  /** One demo visitor: from a signed pass the server issued (D-085). Absent = no valid pass. */
  clientKey?: string;
  /** The demo visitor's network: a keyed hash, derived on the server (D-084). */
  networkKey?: string;
}

/** How a change was made. */
export type ChangeVia = "manual" | "voice" | "text_command" | "system";

/**
 * Append-only audit trail entry (D-025), stored separately from the records it describes.
 * `before`/`after` hold field snapshots or small summaries — never secrets or raw documents.
 */
export interface AuditEvent {
  id: string;
  orgId: string;
  at: string;
  actor: { userId: string; via: ChangeVia };
  action: string;
  /** "agent_task": a step of the voice agent (D-034); `batchId` is then the document it touched, or the task id for task-level events. */
  entity: { type: "batch" | "order" | "agent_task"; id: string };
  batchId: string;
  target: { kind: "group" | "row"; id: string; field?: string } | null;
  before: unknown;
  after: unknown;
  summary: string;
  revision: number | null;
  requestId: string | null;
  /** Hash of the request payload that produced this event (idempotency, P-018). */
  requestFingerprint?: string | null;
  proposalId: string | null;
}

/** One uploaded salesperson document and everything derived from it. */
export interface Batch {
  id: string;
  /** Owning organisation. Absent on records created before v1.0 (read as the dev organisation). */
  orgId?: string;
  createdBy?: string;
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
  orgId?: string;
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
