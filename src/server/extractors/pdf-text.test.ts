import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { PdfTextExtractor } from "./pdf-text";
import { ExtractionError } from "../ports";

/**
 * D-163: the Docker demo reads the PDF actually uploaded (its own text, by fixed rules) — no AI, no network, no key —
 * instead of returning one built-in sample whatever the file. Real PDFs are built here with pdf-lib, as the synthetic
 * test invoices are.
 */
async function invoicePdf(retailer: string, rows: [string, number, string, number][]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const f = await pdf.embedFont(StandardFonts.Helvetica);
  const t = (s: string, x: number, y: number, size = 11) => page.drawText(s, { x, y, size, font: f });
  t("SYNTHETIC TEST DOCUMENT - not a real invoice", 50, 800, 9);
  t("TAX INVOICE", 50, 765, 18);
  t(`Bill to: ${retailer}`, 50, 735, 12);
  t("Invoice No: SYN-9001", 50, 715);
  t("Invoice Date: 30/11/2026", 330, 715);
  let y = 680;
  t("Item", 50, y);
  t("Qty", 300, y);
  t("Unit", 360, y);
  t("Rate", 430, y);
  for (const [item, qty, unit, rate] of rows) {
    y -= 24;
    t(item, 50, y);
    t(String(qty), 300, y);
    t(unit, 360, y);
    t(String(rate), 430, y);
  }
  t("Total", 50, y - 30);
  t("1440", 430, y - 30);
  return pdf.save();
}

const reader = new PdfTextExtractor();
const read = (bytes: Uint8Array, mimeType: "application/pdf" | "image/png" = "application/pdf") => reader.extract({ bytes, mimeType });
const show = (f: { status: string; value: string | null }) => (f.status === "present" ? f.value : `<${f.status}>`);

describe("PDF text reader (D-163)", () => {
  it("reads the uploaded invoice's own retailer and lines — different files give different results", async () => {
    const a = await read(await invoicePdf("Joshi Kirana Store", [["Tata Tea 250g", 12, "pkt", 140], ["Maggi Masala 70g", 8, "box", 120]]));
    expect(a.retailer_groups.map((g) => show(g.retailer_name))).toEqual(["Joshi Kirana Store"]);
    expect(a.retailer_groups[0].rows.map((r) => [show(r.product_name), show(r.quantity), show(r.unit), show(r.selling_rate)])).toEqual([
      ["Tata Tea 250g", "12", "packet", "140"],
      ["Maggi Masala 70g", "8", "box", "120"],
    ]);
    const b = await read(await invoicePdf("Agarwal Kirana Store", [["Surf Excel 500g", 8, "pkt", 110]]));
    expect(show(b.retailer_groups[0].retailer_name)).toBe("Agarwal Kirana Store");
    expect(b.retailer_groups[0].rows.map((r) => show(r.product_name))).toEqual(["Surf Excel 500g"]);
    expect(a.document_notes[0]).toMatch(/no AI/);
    expect(reader.demo).toBe(false);
  });

  it("a photo is refused plainly, never answered with sample data", async () => {
    await expect(read(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png")).rejects.toMatchObject({ category: "unsupported_document" });
  });

  it("a PDF with no text (a scan) is refused plainly, with what to do instead", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([595, 842]);
    const err = await read(await pdf.save()).catch((e) => e);
    expect(err).toBeInstanceOf(ExtractionError);
    expect(err.message).toMatch(/no text to read/);
  });

  it("a broken file is refused plainly", async () => {
    await expect(read(new TextEncoder().encode("%PDF-1.7 not really"))).rejects.toMatchObject({ category: "unsupported_document" });
  });
});
