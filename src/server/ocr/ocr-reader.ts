import { toExtractionResult } from "@/domain/extraction-result";
import { DEFAULT_OCR_MIN_CONFIDENCE, structureOcr } from "@/domain/ocr-structure";
import { ExtractionError, type DocumentReader, type ProviderAttemptRecord } from "../ports";
import type { OcrReader } from "./cloud-vision";

/** At most this much evidence is kept per reading (the result schema's own limit). */
const MAX_EVIDENCE = 5000;

/**
 * The fallback path's reader (D-122): OCR, then the structuring rules (`structureOcr`), returned as the same
 * `ExtractionResult` every reader returns, with evidence for every value. No model is involved.
 */
export function ocrDocumentReader(ocr: OcrReader, opts: { minConfidence?: number } = {}): DocumentReader {
  const minConfidence = opts.minConfidence ?? DEFAULT_OCR_MIN_CONFIDENCE;
  return {
    kind: "ocr",
    provider: ocr.provider,
    model: ocr.model,
    demo: false,
    gatesRequests: true,
    async read(input) {
      let attempts: ProviderAttemptRecord[] = [];
      const pages = await ocr.read({
        ...input,
        onAttempts: (a) => {
          attempts = a;
          input.onAttempts?.(a);
        },
      });
      const structured = structureOcr(pages, { minConfidence });
      if (!structured.ok) {
        throw new ExtractionError(
          structured.reason === "no_text"
            ? "The fallback reader found no text in this document. Check the photo, or enter the order manually."
            : "The fallback reader found text but no order lines (a product with a quantity) in this document. Enter the order manually.",
          "incomplete_output",
        );
      }
      return toExtractionResult(structured.output, { kind: "ocr", provider: ocr.provider, model: ocr.model, servedModel: null }, attempts, { fields: structured.evidence.slice(0, MAX_EVIDENCE) });
    },
  };
}
