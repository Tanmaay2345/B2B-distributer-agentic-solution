/**
 * Retailer-invoice fields Claude sends after reading a bill. Kairo stores them on a
 * document in review. Totals are computed here; nothing in this module calls an AI service.
 */

export interface InvoiceLineInput {
  description: string;
  qty: number;
  unit?: string;
  unit_price: number;
  hsn?: string;
  gst_percent?: number;
}

export interface InvoiceInput {
  retailer_name?: string;
  vendor_name?: string;
  gstin?: string;
  invoice_number: string;
  invoice_date: string;
  line_items: InvoiceLineInput[];
  discount_percent?: number;
  discount_amount?: number;
  stated_total?: number;
  notes?: string;
}

export interface ComputedLine {
  description: string;
  qty: number;
  unit: string;
  unitPrice: number;
  amount: number;
  hsn: string | null;
  gstPercent: number;
  gstAmount: number;
}

export interface ComputedInvoice {
  retailerName: string;
  gstin: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  lines: ComputedLine[];
  subtotal: number;
  discountPercent: number | null;
  discountAmount: number;
  gstAmount: number;
  total: number;
  statedTotal: number | null;
  notes: string | null;
  warnings: string[];
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DMY_DATE = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/;

export function parseInvoiceDate(input: string): string | null {
  const text = input.trim();
  const iso = ISO_DATE.exec(text);
  const dmy = DMY_DATE.exec(text);
  const parts = iso
    ? { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) }
    : dmy
      ? { y: Number(dmy[3]), m: Number(dmy[2]), d: Number(dmy[1]) }
      : null;
  if (!parts) return null;
  const date = new Date(Date.UTC(parts.y, parts.m - 1, parts.d));
  if (date.getUTCFullYear() !== parts.y || date.getUTCMonth() !== parts.m - 1 || date.getUTCDate() !== parts.d) return null;
  return `${String(parts.y).padStart(4, "0")}-${String(parts.m).padStart(2, "0")}-${String(parts.d).padStart(2, "0")}`;
}

function money(n: number): number {
  return Math.round(n * 100) / 100;
}

function rupees(n: number): string {
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: n % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

export function computeInvoice(input: InvoiceInput): ComputedInvoice {
  const retailerName = (input.retailer_name ?? input.vendor_name ?? "").trim();
  if (!retailerName) throw new Error("retailer_name is required. On a retailer bill this is the shop name printed on it.");
  const invoiceNumber = input.invoice_number.trim();
  if (!invoiceNumber) throw new Error("invoice_number is required.");
  const invoiceDate = parseInvoiceDate(input.invoice_date);
  if (!invoiceDate) throw new Error("invoice_date must be YYYY-MM-DD or DD/MM/YYYY.");
  if (!input.line_items?.length) throw new Error("line_items must contain at least one product.");

  const lines: ComputedLine[] = input.line_items.map((line, index) => {
    const description = line.description?.trim() ?? "";
    if (!description) throw new Error(`line_items[${index}].description is required.`);
    if (!Number.isFinite(line.qty) || line.qty <= 0) throw new Error(`line_items[${index}].qty must be greater than zero.`);
    if (!Number.isFinite(line.unit_price) || line.unit_price <= 0) throw new Error(`line_items[${index}].unit_price must be greater than zero.`);
    const gstPercent = line.gst_percent ?? 0;
    if (!Number.isFinite(gstPercent) || gstPercent < 0 || gstPercent > 100) throw new Error(`line_items[${index}].gst_percent must be between 0 and 100.`);
    const amount = money(line.qty * line.unit_price);
    return {
      description,
      qty: line.qty,
      unit: (line.unit?.trim() || "pcs"),
      unitPrice: line.unit_price,
      amount,
      hsn: line.hsn?.trim() || null,
      gstPercent,
      gstAmount: money(amount * (gstPercent / 100)),
    };
  });

  const subtotal = money(lines.reduce((sum, line) => sum + line.amount, 0));
  const gstAmount = money(lines.reduce((sum, line) => sum + line.gstAmount, 0));
  let discountAmount = 0;
  let discountPercent: number | null = null;
  if (input.discount_amount !== undefined) {
    if (!Number.isFinite(input.discount_amount) || input.discount_amount < 0) throw new Error("discount_amount must be zero or more.");
    discountAmount = money(input.discount_amount);
  }
  if (input.discount_percent !== undefined) {
    if (!Number.isFinite(input.discount_percent) || input.discount_percent < 0 || input.discount_percent > 100) {
      throw new Error("discount_percent must be between 0 and 100.");
    }
    discountPercent = input.discount_percent;
    if (input.discount_amount === undefined) discountAmount = money(subtotal * (input.discount_percent / 100));
  }
  if (discountAmount > subtotal) throw new Error("discount cannot be larger than the subtotal.");

  const total = money(subtotal - discountAmount + gstAmount);
  const warnings: string[] = [];
  const statedTotal = input.stated_total ?? null;
  if (statedTotal !== null) {
    if (!Number.isFinite(statedTotal)) throw new Error("stated_total must be a number.");
    if (money(statedTotal) !== total) {
      warnings.push(`The bill's stated total ${rupees(statedTotal)} does not match the computed total ${rupees(total)}.`);
    }
  }
  if (discountPercent !== null && input.discount_amount !== undefined) {
    const fromPercent = money(subtotal * (discountPercent / 100));
    if (fromPercent !== discountAmount) {
      warnings.push(`Discount ${discountPercent}% of ${rupees(subtotal)} is ${rupees(fromPercent)}, and the discount amount sent was ${rupees(discountAmount)}. The amount was kept.`);
    }
  }

  return {
    retailerName,
    gstin: input.gstin?.trim() || null,
    invoiceNumber,
    invoiceDate,
    lines,
    subtotal,
    discountPercent,
    discountAmount,
    gstAmount,
    total,
    statedTotal,
    notes: input.notes?.trim() || null,
    warnings,
  };
}

export function invoiceNotes(invoice: ComputedInvoice): string[] {
  const notes = [
    "Added by Claude via MCP. Check the values, then approve to create the draft order.",
    `Invoice number: ${invoice.invoiceNumber}`,
    `Invoice date: ${invoice.invoiceDate}`,
    `Subtotal: ${rupees(invoice.subtotal)}`,
  ];
  if (invoice.discountAmount > 0) {
    const pct = invoice.discountPercent !== null ? ` (${invoice.discountPercent}%)` : "";
    notes.push(`Discount${pct}: ${rupees(invoice.discountAmount)}`);
  }
  if (invoice.gstAmount > 0) notes.push(`GST: ${rupees(invoice.gstAmount)}`);
  if (invoice.gstin) notes.push(`GSTIN: ${invoice.gstin}`);
  notes.push(`Total: ${rupees(invoice.total)}`);
  for (const line of invoice.lines) {
    if (line.hsn) notes.push(`HSN ${line.hsn}: ${line.description}`);
    if (line.gstPercent > 0) notes.push(`GST ${line.gstPercent}% on ${line.description}`);
  }
  if (invoice.notes) notes.push(invoice.notes);
  for (const warning of invoice.warnings) notes.push(warning);
  return notes;
}

export function discountText(invoice: ComputedInvoice): string | null {
  if (invoice.discountAmount <= 0) return null;
  if (invoice.discountPercent !== null) return `${invoice.discountPercent}% (${rupees(invoice.discountAmount)})`;
  return rupees(invoice.discountAmount);
}

export function invoiceMarker(invoiceNumber: string): string {
  return `Invoice number: ${invoiceNumber}`;
}
