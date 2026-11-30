import "server-only";
import type { ExtractionOutput } from "@/domain/extraction";
import { DEFAULT_OCR_MIN_CONFIDENCE, structureOcr, type OcrPage, type OcrWord } from "@/domain/ocr-structure";
import { ExtractionError, type Extractor, type ExtractorInput } from "../ports";

/**
 * D-163 (QA audit, 2026-11-30): a reader that needs no AI, no network and no key — for the one-command Docker demo,
 * where the earlier demo reader returned the same built-in sample whatever was uploaded.
 *
 * It reads the words a digital PDF already carries (its text layer, through pdf.js, which the app already uses in the
 * browser for file discovery) with their positions, and hands them to the same deterministic structuring rules the OCR
 * fallback uses (`structureOcr`, D-122/D-163). So it reads what is really in the file, and every value goes to review.
 *
 * It cannot read a photo or a scanned PDF (no text layer): those fail plainly with what to do instead — never a sample.
 */
export const PDF_TEXT_PROVIDER = "pdf-text";
const MAX_PAGES = 5;

export async function pdfTextPages(bytes: Uint8Array): Promise<OcrPage[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, useSystemFonts: false, disableFontFace: true });
  const doc = await task.promise;
  try {
    const pages: OcrPage[] = [];
    for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES); n++) {
      const page = await doc.getPage(n);
      const view = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const words: OcrWord[] = [];
      for (const item of content.items as { str?: string; transform?: number[]; width?: number; height?: number }[]) {
        const text = item.str ?? "";
        if (!text.trim() || !item.transform) continue;
        const [, , , , x, y] = item.transform;
        const h = item.height || Math.abs(item.transform[3]) || 10;
        const w = item.width || h * 0.5 * text.length;
        // One text run can hold several words: split it, sharing its width out by characters.
        const perChar = w / Math.max(1, text.length);
        let cursor = x;
        for (const part of text.split(/(\s+)/)) {
          const pw = perChar * part.length;
          if (part.trim()) {
            const left = cursor / view.width;
            const right = (cursor + pw) / view.width;
            const top = 1 - (y + h) / view.height;
            const bottom = 1 - y / view.height;
            words.push({ text: part, box: [clamp(left), clamp(top), clamp(right), clamp(bottom)], confidence: 1 });
          }
          cursor += pw;
        }
      }
      pages.push({ page: n, words });
    }
    return pages;
  } finally {
    await task.destroy();
  }
}
const clamp = (n: number) => Math.min(1, Math.max(0, n));

export class PdfTextExtractor implements Extractor {
  readonly provider = PDF_TEXT_PROVIDER;
  readonly model = null;
  /** Not canned data: the document's own text, read by rules. */
  readonly demo = false;

  async extract(input: ExtractorInput): Promise<ExtractionOutput> {
    if (input.mimeType !== "application/pdf") {
      throw new ExtractionError(
        "This reader only reads digital PDFs (their own text). A photo or scan needs an AI reader: set EXTRACTION_PROVIDER=gemini with a GEMINI_API_KEY, or enter the order manually.",
        "unsupported_document",
      );
    }
    let pages: OcrPage[];
    try {
      pages = await pdfTextPages(input.bytes);
    } catch (e) {
      // The cause, for the operator (never the file's contents): a broken file, or the reader itself failing to load.
      console.error("pdf-text reader could not open the PDF", e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : "unknown");
      throw new ExtractionError("This PDF could not be opened. Check the file, or enter the order manually.", "unsupported_document");
    }
    if (pages.every((p) => p.words.length === 0)) {
      throw new ExtractionError(
        "This PDF has no text to read (it is a scan or a photo saved as PDF). An AI reader is needed for it: set EXTRACTION_PROVIDER=gemini with a GEMINI_API_KEY, or enter the order manually.",
        "unsupported_document",
      );
    }
    const structured = structureOcr(pages, { minConfidence: DEFAULT_OCR_MIN_CONFIDENCE });
    if (!structured.ok) {
      throw new ExtractionError("The PDF's text was read, but no order lines (a product with a quantity) were found in it. Enter the order manually.", "incomplete_output");
    }
    const notes = structured.output.document_notes.map((n) =>
      n.startsWith("Read by the fallback reader") ? "Read from the PDF's own text by fixed rules (no AI): check every value." : n,
    );
    return { ...structured.output, document_notes: notes };
  }
}
