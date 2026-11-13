import { z } from "zod";
import { numberField, textField, unitField } from "./fields";
import { stripListMarker } from "./retailers";
import { DOCUMENT_TYPES, PRESENCE_STATES, type ProductRow, type RetailerGroup, type ReviewState } from "./types";

/**
 * Structured output every extractor must return. Values are strings exactly as
 * read; the domain (not the model) parses numbers and units. Field names follow
 * the seven provisional reference fields (DESIGN.md §B.0.2).
 */
export const ExtractedFieldSchema = z.object({
  status: z.enum(PRESENCE_STATES),
  value: z.string().nullable(),
  raw: z.string().nullable(),
});

export const ExtractedRowSchema = z.object({
  product_name: ExtractedFieldSchema,
  quantity: ExtractedFieldSchema,
  unit: ExtractedFieldSchema,
  selling_rate: ExtractedFieldSchema,
  discount_or_scheme: ExtractedFieldSchema,
});

export const ExtractedGroupSchema = z.object({
  retailer_name: ExtractedFieldSchema,
  delivery_date_or_instructions: ExtractedFieldSchema,
  /** Store details as written (D-083). Optional: readings stored before D-083 do not have them. */
  retailer_address: ExtractedFieldSchema.optional(),
  retailer_phone: ExtractedFieldSchema.optional(),
  rows: z.array(ExtractedRowSchema),
});

export const ExtractionOutputSchema = z.object({
  /** False when the image is not a sales record at all (e.g. a selfie). */
  is_sales_document: z.boolean(),
  /** What kind of document this is, and its date as written (D-083). Optional for readings stored earlier. */
  document_type: z.enum(DOCUMENT_TYPES).optional(),
  document_date: ExtractedFieldSchema.optional(),
  retailer_groups: z.array(ExtractedGroupSchema),
  /** Rows whose retailer cannot be determined from the document. */
  unassigned_rows: z.array(ExtractedRowSchema),
  document_notes: z.array(z.string()),
});

export type ExtractionOutput = z.infer<typeof ExtractionOutputSchema>;
type ExtractedRow = z.infer<typeof ExtractedRowSchema>;

/** The reader judged the file not to be a sales document (a content judgement, never a provider failure). */
export class ExtractionRejectedError extends Error {
  readonly category = "not_a_sales_document" as const;
}

/** Immutable copy of what a provider returned, kept separate from the corrected review data. */
export interface ExtractionRecord {
  id: string;
  batchId: string;
  orgId: string;
  provider: string;
  model: string | null;
  demo: boolean;
  createdAt: string;
  output: ExtractionOutput;
}

/** Only clearly legible details are kept; nothing is completed or looked up. */
function storeDetails(g: z.infer<typeof ExtractedGroupSchema>): { details?: { address: string | null; phone: string | null } } {
  const legible = (f: z.infer<typeof ExtractedFieldSchema> | undefined) => (f?.status === "present" ? f.value?.trim() || null : null);
  const details = { address: legible(g.retailer_address), phone: legible(g.retailer_phone) };
  return details.address || details.phone ? { details } : {};
}

/** Converts validated extractor output into review state with fresh IDs. */
export function toReviewState(output: ExtractionOutput, newId: () => string): ReviewState {
  if (!output.is_sales_document) {
    throw new ExtractionRejectedError(
      "The uploaded file does not look like a salesperson's sales record.",
    );
  }

  const groups: RetailerGroup[] = [];
  const rows: ProductRow[] = [];

  const toRow = (r: ExtractedRow, groupId: string | null): ProductRow => ({
    id: newId(),
    groupId,
    productName: textField(r.product_name.status, r.product_name.value, r.product_name.raw, "extracted"),
    quantity: numberField(r.quantity.status, r.quantity.value, r.quantity.raw, "extracted"),
    unit: unitField(r.unit.status, r.unit.value, r.unit.raw, "extracted"),
    rate: numberField(r.selling_rate.status, r.selling_rate.value, r.selling_rate.raw, "extracted"),
    discountOrScheme: textField(
      r.discount_or_scheme.status,
      r.discount_or_scheme.value,
      r.discount_or_scheme.raw,
      "extracted",
    ),
  });

  for (const g of output.retailer_groups) {
    const id = newId();
    groups.push({
      id,
      // The slip's list numbering ("1) ") is not part of the store's name (D-111); the literal reading stays in `raw`.
      retailerName: textField(g.retailer_name.status, g.retailer_name.value === null ? null : stripListMarker(g.retailer_name.value), g.retailer_name.raw, "extracted"),
      deliveryOrInstructions: textField(
        g.delivery_date_or_instructions.status,
        g.delivery_date_or_instructions.value,
        g.delivery_date_or_instructions.raw,
        "extracted",
      ),
      ...storeDetails(g),
    });
    for (const r of g.rows) rows.push(toRow(r, id));
  }
  for (const r of output.unassigned_rows) rows.push(toRow(r, null));

  return { groups, rows, documentNotes: output.document_notes };
}
