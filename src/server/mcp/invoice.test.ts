import { describe, expect, it } from "vitest";
import { computeInvoice, invoiceNotes } from "./invoice";

const kirana = {
  vendor_name: "Verma Kirana Store",
  invoice_number: "KS-0187",
  invoice_date: "17/10/2026",
  discount_percent: 5,
  discount_amount: 28,
  stated_total: 532,
  line_items: [{ description: "Tata Salt 1 kg", unit: "pcs", qty: 20, unit_price: 28 }],
};

describe("retailer invoice totals", () => {
  it("maps the Verma Kirana bill to subtotal 560, discount 28, total 532", () => {
    const invoice = computeInvoice(kirana);
    expect(invoice.retailerName).toBe("Verma Kirana Store");
    expect(invoice.invoiceDate).toBe("2026-10-17");
    expect(invoice.subtotal).toBe(560);
    expect(invoice.discountAmount).toBe(28);
    expect(invoice.gstAmount).toBe(0);
    expect(invoice.total).toBe(532);
    expect(invoice.warnings).toEqual([]);
    expect(invoiceNotes(invoice)).toContain("Invoice number: KS-0187");
  });

  it("warns when the printed total does not match", () => {
    const invoice = computeInvoice({ ...kirana, stated_total: 560 });
    expect(invoice.warnings[0]).toMatch(/does not match/);
  });
});
