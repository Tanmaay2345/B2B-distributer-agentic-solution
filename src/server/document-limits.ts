import { inflateSync } from "node:zlib";
import type { PDFDict, PDFDocument, PDFRawStream } from "pdf-lib";
import type { AllowedMimeType } from "@/domain/types";

/**
 * What a document may contain before a paid reader sees it (D-085). File size alone does not bound what a reader
 * consumes: a compressed PDF can hold far more text than its size suggests, so PDFs are opened and measured here, on the
 * server, before anything is sent. These limits reduce the cost of one document; the token budget is what bounds a day.
 */
export interface DocumentLimits {
  maxPdfBytes: number;
  maxPdfPages: number;
  /** Decompressed page and drawing content, images and fonts excluded: roughly how much text a PDF can carry. */
  maxPdfContentBytes: number;
  maxImagePixels: number;
}

export type DocumentRefusal = { reason: "pdf_size" | "pdf_pages" | "pdf_content" | "pdf_unreadable" | "image_pixels" | "image_unreadable"; message: string };

/** Decoded size of one content stream, stopping at `room`. Inflating is capped, so a decompression bomb cannot run. */
function decodedSize(lib: typeof import("pdf-lib"), stream: PDFRawStream, room: number): number {
  const { PDFName } = lib;
  const FILTER = PDFName.of("Filter");
  const filter = stream.dict.lookup(FILTER);
  const raw = stream.contents;
  if (filter === undefined) return raw.length;
  const only = filter instanceof PDFName ? filter : stream.dict.lookupMaybe(FILTER, PDFName) ?? null;
  if (only === PDFName.of("FlateDecode")) {
    try {
      return inflateSync(raw, { maxOutputLength: Math.max(1, room + 1) }).length;
    } catch {
      return room + 1; // larger than allowed, or not valid: never assume it is small
    }
  }
  return raw.length * 10; // another filter or a chain: counted conservatively rather than decoded
}

/**
 * D-137: how many pages a PDF has — the page tree or the page markers, whichever is larger (the same count the limits
 * use), or null when it cannot be opened. Used where a reader can take only so many pages (Cloud Vision: 5).
 */
export async function pdfPageCount(bytes: Uint8Array): Promise<number | null> {
  const { PDFDocument } = await import("pdf-lib");
  try {
    const tree = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
    const markers = Buffer.from(bytes).toString("latin1").match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
    return Math.max(tree, markers);
  } catch {
    return null;
  }
}

async function inspectPdf(bytes: Uint8Array, limits: DocumentLimits): Promise<DocumentRefusal | null> {
  const mb = (n: number) => `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
  if (bytes.length > limits.maxPdfBytes) return { reason: "pdf_size", message: `This PDF is larger than the ${mb(limits.maxPdfBytes)} allowed for automatic reading, so it was not read.` };
  // Loaded here: only a PDF about to be read needs this library, and every request would otherwise load it (D-087).
  const lib = await import("pdf-lib");
  const { PDFDocument, PDFName, PDFRawStream: RawStream } = lib;
  let pdf: PDFDocument;
  let treePages: number;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    treePages = pdf.getPageCount(); // the parser is lenient: a broken file can load and only fail here
  } catch {
    return { reason: "pdf_unreadable", message: "This PDF could not be opened (it may be damaged or password-protected), so it was not read." };
  }
  // The page tree can be written to under-report; a marker count catches pages it leaves out. The larger number wins.
  const markers = Buffer.from(bytes).toString("latin1").match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  const pages = Math.max(treePages, markers);
  if (pages > limits.maxPdfPages) return { reason: "pdf_pages", message: `This PDF has ${pages} pages, more than the ${limits.maxPdfPages} allowed for automatic reading, so it was not read. Upload the pages you need.` };
  const SUBTYPE = PDFName.of("Subtype");
  const IMAGE = PDFName.of("Image");
  const FONT_KEYS = ["Length1", "Length2", "Length3"].map((k) => PDFName.of(k));
  let content = 0;
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (!(object instanceof RawStream)) continue;
    const dict: PDFDict = object.dict;
    if (dict.lookup(SUBTYPE) === IMAGE || FONT_KEYS.some((k) => dict.has(k))) continue;
    content += decodedSize(lib, object, limits.maxPdfContentBytes - content);
    if (content > limits.maxPdfContentBytes) return { reason: "pdf_content", message: "This PDF holds too much text for automatic reading, so it was not read. Upload just the pages you need." };
  }
  return null;
}

/** Width and height from the file's own header, or null when the header cannot be read. Nothing is decoded. */
export function imageSize(bytes: Uint8Array, mimeType: AllowedMimeType): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === "image/png") return bytes.length >= 24 ? { width: view.getUint32(16), height: view.getUint32(20) } : null;
  if (mimeType === "image/jpeg") {
    for (let i = 2; i + 9 < bytes.length; ) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: view.getUint16(i + 5), width: view.getUint16(i + 7) };
      i += 2 + view.getUint16(i + 2);
    }
    return null;
  }
  if (mimeType === "image/webp" && bytes.length >= 30) {
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8X") return { width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)), height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
    if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") {
      const b = view.getUint32(21, true);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** Null when the document may be sent to a paid reader. `strictImages` also refuses an image whose size cannot be read. */
export async function inspectDocument(bytes: Uint8Array, mimeType: AllowedMimeType, limits: DocumentLimits, strictImages: boolean): Promise<DocumentRefusal | null> {
  if (mimeType === "application/pdf") return inspectPdf(bytes, limits);
  const size = imageSize(bytes, mimeType);
  if (!size || size.width === 0 || size.height === 0) return strictImages ? { reason: "image_unreadable", message: "This image could not be opened, so it was not read." } : null;
  if (size.width * size.height > limits.maxImagePixels) return { reason: "image_pixels", message: "This image is too large for automatic reading, so it was not read. Upload a smaller photo." };
  return null;
}
