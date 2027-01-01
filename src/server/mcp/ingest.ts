import type { Actor, Batch } from "@/domain/types";
import { getService } from "@/server/container";
import { ServiceError } from "@/server/service";
import { computeInvoice, discountText, invoiceMarker, invoiceNotes, type InvoiceInput } from "./invoice";
import { renderInvoicePdf } from "./slip-pdf";

export interface IngestResult {
  batchId: string;
  status: Batch["status"];
  revision: number;
  retailerName: string;
  invoiceNumber: string;
  subtotal: number;
  discountAmount: number;
  gstAmount: number;
  total: number;
  warnings: string[];
  duplicate: boolean;
  path: string;
}

function pathFor(batchId: string): string {
  return `/retailers/documents/${batchId}`;
}

function existingInvoice(batches: Batch[], invoiceNumber: string, retailerName: string): Batch | null {
  const marker = invoiceMarker(invoiceNumber);
  const retailer = retailerName.trim().toLowerCase();
  return (
    batches.find((batch) => {
      if (batch.status === "cancelled" || !batch.review) return false;
      const notes = batch.review.documentNotes;
      if (!notes.includes(marker)) return false;
      return batch.review.groups.some((group) => (group.retailerName.value ?? "").trim().toLowerCase() === retailer);
    }) ?? null
  );
}

/**
 * Stores a retailer invoice Claude has already read and the distributor has confirmed.
 * The document lands in review. A person still approves it in Kairo before a draft order exists.
 * No extraction provider is called.
 */
export async function ingestConfirmedInvoice(actor: Actor, input: InvoiceInput): Promise<IngestResult> {
  const invoice = computeInvoice(input);
  const service = getService().forActor(actor);
  const batches = await service.listSummaries();
  const prior = existingInvoice(batches, invoice.invoiceNumber, invoice.retailerName);
  if (prior) {
    return {
      batchId: prior.id,
      status: prior.status,
      revision: prior.revision,
      retailerName: invoice.retailerName,
      invoiceNumber: invoice.invoiceNumber,
      subtotal: invoice.subtotal,
      discountAmount: invoice.discountAmount,
      gstAmount: invoice.gstAmount,
      total: invoice.total,
      warnings: [...invoice.warnings, `Invoice ${invoice.invoiceNumber} for ${invoice.retailerName} is already in Kairo.`],
      duplicate: true,
      path: pathFor(prior.id),
    };
  }

  const pdf = await renderInvoicePdf(invoice);
  const uploaded = await service.upload({
    bytes: pdf,
    originalName: `${invoice.invoiceNumber} ${invoice.retailerName}.pdf`.slice(0, 200),
  });

  try {
    let batch = await service.startManualEntry(uploaded.id);
    batch = await service.edit(batch.id, { op: "add_group" }, batch.revision);
    const groupId = batch.review?.groups.at(-1)?.id;
    if (!groupId) throw new ServiceError("INVALID_STATE", "The retailer could not be added.");
    batch = await service.edit(batch.id, { op: "set_group_field", groupId, field: "retailerName", status: "present", value: invoice.retailerName }, batch.revision);
    const narration = `Invoice ${invoice.invoiceNumber} dated ${invoice.invoiceDate}`;
    batch = await service.edit(batch.id, { op: "set_group_field", groupId, field: "deliveryOrInstructions", status: "present", value: narration }, batch.revision);

    const discount = discountText(invoice);
    for (const [index, line] of invoice.lines.entries()) {
      batch = await service.edit(
        batch.id,
        { op: "add_row", groupId, values: { productName: line.description, quantity: String(line.qty), unit: line.unit } },
        batch.revision,
      );
      const rowId = batch.review?.rows.at(-1)?.id;
      if (!rowId) throw new ServiceError("INVALID_STATE", "The product line could not be added.");
      batch = await service.edit(batch.id, { op: "set_row_field", rowId, field: "rate", status: "present", value: String(line.unitPrice) }, batch.revision);
      if (index === 0 && discount) {
        batch = await service.edit(batch.id, { op: "set_row_field", rowId, field: "discountOrScheme", status: "present", value: discount }, batch.revision);
      }
    }

    batch = await service.setDocumentNotes(batch.id, invoiceNotes(invoice));
    batch = await service.placeConfirmedInvoice(batch.id, invoice.invoiceDate);
    return {
      batchId: batch.id,
      status: batch.status,
      revision: batch.revision,
      retailerName: invoice.retailerName,
      invoiceNumber: invoice.invoiceNumber,
      subtotal: invoice.subtotal,
      discountAmount: invoice.discountAmount,
      gstAmount: invoice.gstAmount,
      total: invoice.total,
      warnings: invoice.warnings,
      duplicate: false,
      path: pathFor(batch.id),
    };
  } catch (error) {
    await service.cancel(uploaded.id).catch(() => undefined);
    throw error;
  }
}

export async function listInvoices(actor: Actor, filter: { retailer?: string; status?: string }) {
  const service = getService().forActor(actor);
  const batches = await service.listSummaries();
  const retailer = filter.retailer?.trim().toLowerCase();
  return batches
    .filter((batch) => batch.status !== "cancelled")
    .filter((batch) => !filter.status || batch.status === filter.status)
    .map((batch) => {
      const names = batch.review?.groups.map((group) => group.retailerName.value).filter((name): name is string => Boolean(name)) ?? [];
      const invoiceNumber = batch.review?.documentNotes.find((note) => note.startsWith("Invoice number: "))?.slice("Invoice number: ".length) ?? null;
      const totalNote = batch.review?.documentNotes.find((note) => note.startsWith("Total: ")) ?? null;
      return {
        batchId: batch.id,
        status: batch.status,
        documentName: batch.document.originalName,
        retailers: names,
        invoiceNumber,
        total: totalNote,
        createdAt: batch.createdAt,
        path: pathFor(batch.id),
      };
    })
    .filter((row) => !retailer || row.retailers.some((name) => name.toLowerCase().includes(retailer)));
}

export async function getInvoice(actor: Actor, batchId: string) {
  const view = await getService().forActor(actor).view(batchId);
  return {
    batchId: view.batch.id,
    status: view.batch.status,
    revision: view.batch.revision,
    documentName: view.batch.document.originalName,
    review: view.batch.review,
    issues: view.issues,
    path: pathFor(view.batch.id),
  };
}
