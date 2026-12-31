import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import type { ComputedInvoice } from "./invoice";

/** A one-page PDF of the confirmed invoice, stored as the document Kairo reviews. */
export async function renderInvoicePdf(invoice: ComputedInvoice): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.12, 0.14, 0.16);
  let y = 790;
  const safe = (text: string) => text.replace(/[^\x20-\x7E]/g, "?").slice(0, 90);
  const line = (text: string, size = 11, face = font) => {
    page.drawText(safe(text), { x: 48, y, size, font: face, color: ink });
    y -= size + 8;
  };
  line(invoice.retailerName, 18, bold);
  line(`Invoice ${invoice.invoiceNumber}`);
  line(`Date ${invoice.invoiceDate}`);
  if (invoice.gstin) line(`GSTIN ${invoice.gstin}`);
  y -= 8;
  line("Item                          Qty   Unit    Rate     Amount", 10, bold);
  for (const item of invoice.lines) {
    line(`${item.description}   ${item.qty} ${item.unit}   ${item.unitPrice}   ${item.amount}`, 10);
  }
  y -= 6;
  line(`Subtotal  ${invoice.subtotal}`);
  if (invoice.discountAmount > 0) line(`Discount  ${invoice.discountAmount}`);
  if (invoice.gstAmount > 0) line(`GST  ${invoice.gstAmount}`);
  line(`Total  ${invoice.total}`, 12, bold);
  line("Confirmed in Claude and added to Kairo.", 9);
  return doc.save();
}
