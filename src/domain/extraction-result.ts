import { z } from "zod";
import { ExtractedFieldSchema, ExtractionOutputSchema, type ExtractionOutput } from "./extraction";

/**
 * The provider-independent result of reading a document (D-116, harness Phase 1), version 1.
 *
 * Every reader returns this: Gemini today (a multimodal model that answers the structure directly), the OCR fallback later
 * (OCR text and positions turned into the same structure by deterministic rules). `output` is the existing
 * `ExtractionOutput`, unchanged, so review, validation and approval keep working on exactly what they use now. What a
 * reader adds beyond it is optional: `evidence` says where on the page each value was read and how sure the reader was.
 *
 * Nothing is stored in this shape yet (no migration in Phase 1); the service wraps every reading in it and validates it
 * before anything is placed or saved.
 */

export const EXTRACTION_RESULT_SCHEMA_VERSION = 1 as const;

export const READER_KINDS = ["multimodal_model", "ocr"] as const;
export type ReaderKind = (typeof READER_KINDS)[number];

/** Normalised to the page: [left, top, right, bottom], each 0–1, left < right and top < bottom. */
const BoxSchema = z
  .tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)])
  .refine(([l, t, r, b]) => l < r && t < b, "A box must have its left edge before its right edge and its top above its bottom.");

/** Where one value of `output` came from. `path` points at a field, e.g. "/retailer_groups/0/rows/2/quantity". */
export const FieldEvidenceSchema = z.object({
  path: z.string().regex(/^\/(retailer_groups\/\d+\/(retailer_name|delivery_date_or_instructions|retailer_address|retailer_phone|rows\/\d+\/(product_name|quantity|unit|selling_rate|discount_or_scheme))|unassigned_rows\/\d+\/(product_name|quantity|unit|selling_rate|discount_or_scheme)|document_date)$/),
  page: z.number().int().min(1),
  box: BoxSchema,
  /** The reader's own confidence, 0–1. Not comparable across providers; thresholds are set per reader from a benchmark. */
  confidence: z.number().min(0).max(1),
  /** The text exactly as read at that place. */
  text: z.string().max(500),
});
export type FieldEvidence = z.infer<typeof FieldEvidenceSchema>;

/** One request of a reading, as the audit keeps it (D-114). Checked loosely here: the server's type is the source. */
const AttemptSchema = z.object({ n: z.number().int().min(1), outcome: z.enum(["answered", "error", "timed_out", "refused"]) }).passthrough();

export const ExtractionResultSchema = z.object({
  schemaVersion: z.literal(EXTRACTION_RESULT_SCHEMA_VERSION),
  source: z.object({
    kind: z.enum(READER_KINDS),
    provider: z.string().min(1).max(80),
    model: z.string().max(120).nullable(),
    /** The model the provider said answered, when it says (D-114). */
    servedModel: z.string().max(120).nullable(),
    /** D-119: this reader answered because the primary failed for this provider-side reason. */
    fallbackFrom: z.object({ provider: z.string().min(1).max(80), model: z.string().max(120).nullable(), category: z.string().min(1).max(60) }).optional(),
  }),
  output: ExtractionOutputSchema,
  evidence: z.object({ fields: z.array(FieldEvidenceSchema).max(5000) }).optional(),
  attempts: z.array(AttemptSchema),
});
export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;

export type ExtractionResultSource = ExtractionResult["source"];

/** Wraps a reader's structured answer. The answer is not changed. */
export function toExtractionResult(output: ExtractionOutput, source: ExtractionResultSource, attempts: readonly AttemptLike[] = [], evidence?: ExtractionResult["evidence"]): ExtractionResult {
  return { schemaVersion: EXTRACTION_RESULT_SCHEMA_VERSION, source, output, ...(evidence ? { evidence } : {}), attempts: attempts.map((a) => ({ ...a })) };
}

/** What a result needs of an attempt; the server's `ProviderAttemptRecord` (D-114) is one. */
export interface AttemptLike {
  n: number;
  outcome: "answered" | "error" | "timed_out" | "refused";
}

export type ResultCheck = { ok: true; result: ExtractionResult } | { ok: false; problem: "structure" | "evidence" };

/**
 * Checks a result before anything is placed or saved: the structure (the same `ExtractionOutputSchema` every reading
 * already passes) and, when present, that every piece of evidence points at a field that exists in `output`.
 * Evidence never changes `output`; a reader whose evidence does not match its own answer is rejected, not repaired.
 */
export function checkExtractionResult(value: unknown): ResultCheck {
  const parsed = ExtractionResultSchema.safeParse(value);
  if (!parsed.success) {
    const onlyEvidence = parsed.error.issues.every((i) => i.path[0] === "evidence");
    return { ok: false, problem: onlyEvidence ? "evidence" : "structure" };
  }
  const result = parsed.data;
  for (const e of result.evidence?.fields ?? []) {
    if (!fieldAt(result.output, e.path)) return { ok: false, problem: "evidence" };
  }
  return { ok: true, result };
}

/** The field a JSON-pointer-like path names, or null if there is none. */
export function fieldAt(output: ExtractionOutput, path: string): z.infer<typeof ExtractedFieldSchema> | null {
  let node: unknown = output;
  for (const part of path.split("/").slice(1)) {
    if (node === null || typeof node !== "object") return null;
    node = Array.isArray(node) ? node[Number(part)] : (node as Record<string, unknown>)[part];
  }
  return ExtractedFieldSchema.safeParse(node).success ? (node as z.infer<typeof ExtractedFieldSchema>) : null;
}
