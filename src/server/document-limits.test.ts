import { deflateSync } from "node:zlib";
import { PDFDocument, PDFName, PDFRawStream, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { inspectDocument, imageSize, type DocumentLimits } from "./document-limits";
import { DEFAULT_READING_LIMITS } from "./service";

/** D-085: measured on the server before anything is sent. The PDFs are built here; none is a real document. */
const demo = DEFAULT_READING_LIMITS.documents.demo;
const signedIn = DEFAULT_READING_LIMITS.documents.signedIn;
const pdfOf = async (pages: number, fill?: (doc: PDFDocument) => Promise<void>) => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  await fill?.(doc);
  return doc.save();
};
const check = (bytes: Uint8Array, limits: DocumentLimits = demo) => inspectDocument(bytes, "application/pdf", limits, true);

describe("PDFs", () => {
  it("accepts an ordinary short slip", async () => {
    expect(await check(await pdfOf(3))).toBeNull();
  });
  it("refuses more pages than allowed, with the demo stricter than a signed-in user", async () => {
    const four = await pdfOf(4);
    expect(await check(four)).toMatchObject({ reason: "pdf_pages" });
    expect(await check(four, signedIn)).toBeNull();
    expect(await check(await pdfOf(21), signedIn)).toMatchObject({ reason: "pdf_pages" });
  });
  it("counts pages hidden from the page tree", async () => {
    const shown = await pdfOf(1);
    const extra = new TextEncoder().encode("\n% /Type /Page\n% /Type /Page\n% /Type /Page\n% /Type /Page\n");
    const bytes = new Uint8Array([...shown, ...extra]);
    expect(await check(bytes)).toMatchObject({ reason: "pdf_pages" });
  });
  it("refuses a small but dense PDF: one page, heavily compressed text", async () => {
    const dense = await pdfOf(1, async (doc) => {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const page = doc.getPage(0);
      for (let i = 0; i < 3000; i++) page.drawText("Maggi Masala 70g 10 cases at 120 rupees, Colgate 100g 24 pieces at 48 rupees", { x: 10, y: 10, size: 6, font });
    });
    expect(dense.length).toBeLessThan(demo.maxPdfBytes);
    expect(await check(dense)).toMatchObject({ reason: "pdf_content" });
  });
  it("a decompression bomb is stopped by the cap, not inflated", async () => {
    const bytes = await pdfOf(1, async (doc) => {
      const data = deflateSync(Buffer.alloc(200 * 1024 * 1024, 0x20));
      const dict = doc.context.obj({ Filter: "FlateDecode", Length: data.length });
      doc.context.register(PDFRawStream.of(dict, data));
    });
    expect(bytes.length).toBeLessThan(demo.maxPdfBytes);
    expect(await check(bytes)).toMatchObject({ reason: "pdf_content" });
  });
  it("an unknown filter is counted, not assumed small", async () => {
    const bytes = await pdfOf(1, async (doc) => {
      const dict = doc.context.obj({ Filter: PDFName.of("LZWDecode"), Length: 30_000 });
      doc.context.register(PDFRawStream.of(dict, new Uint8Array(30_000)));
    });
    expect(await check(bytes)).toMatchObject({ reason: "pdf_content" });
  });
  it("images and fonts are not text: a scanned page passes", async () => {
    const bytes = await pdfOf(1, async (doc) => {
      const dict = doc.context.obj({ Subtype: "Image", Length: 500_000 });
      doc.context.register(PDFRawStream.of(dict, new Uint8Array(500_000)));
    });
    expect(await check(bytes)).toBeNull();
  });
  it("refuses a PDF over the size allowed", async () => {
    expect(await check(new Uint8Array(demo.maxPdfBytes + 1))).toMatchObject({ reason: "pdf_size" });
  });
  it("refuses anything that does not open, whatever its first bytes say", async () => {
    expect(await check(new TextEncoder().encode("%PDF-1.7\nthis is not a pdf"))).toMatchObject({ reason: "pdf_unreadable" });
  });
});

describe("images", () => {
  const png = (w: number, h: number) => {
    const b = new Uint8Array(26);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(b.buffer).setUint32(16, w);
    new DataView(b.buffer).setUint32(20, h);
    return b;
  };
  it("reads the size from the header and refuses an enormous image", async () => {
    expect(imageSize(png(4000, 3000), "image/png")).toEqual({ width: 4000, height: 3000 });
    expect(await inspectDocument(png(4000, 3000), "image/png", demo, true)).toBeNull(); // a 12 MP phone photo
    expect(await inspectDocument(png(20000, 20000), "image/png", demo, true)).toMatchObject({ reason: "image_pixels" });
  });
  it("reads JPEG size past its other markers", () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x0b, 0xb8, 0x0f, 0xa0, 3, 0, 0, 0, 0]);
    expect(imageSize(jpeg, "image/jpeg")).toEqual({ width: 4000, height: 3000 });
  });
  it("the demo refuses an image it cannot measure; a signed-in reader is not held to that", async () => {
    const junk = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    expect(await inspectDocument(junk, "image/png", demo, true)).toMatchObject({ reason: "image_unreadable" });
    expect(await inspectDocument(junk, "image/png", signedIn, false)).toBeNull();
  });
});
