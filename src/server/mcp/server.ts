import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Actor } from "@/domain/types";
import { getInvoice, ingestConfirmedInvoice, listInvoices } from "./ingest";

const lineSchema = z.object({
  description: z.string().describe("Product name as printed, for example Tata Salt 1 kg"),
  qty: z.number().describe("Quantity"),
  unit: z.string().optional().describe("Unit as printed, for example pcs"),
  unit_price: z.number().describe("Rate per unit in rupees"),
  hsn: z.string().optional(),
  gst_percent: z.number().optional().describe("GST percent on this line. Omit when the bill has no GST."),
});

function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : "The invoice could not be saved.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** MCP tools for one Kairo caller. Claude reads the bill; these tools only store confirmed fields. */
export function createKairoMcpServer(actor: Actor, origin: string) {
  const server = new McpServer({ name: "kairo", version: "1.0.0" });

  server.tool(
    "add_invoice",
    "Save a retailer invoice the distributor has confirmed in Claude. Send only values printed on the bill. Kairo computes line amounts, discount and total, and opens the invoice in review. A person approves it in Kairo before a draft order is created. retailer_name is the shop named on the bill (vendor_name is accepted as the same field).",
    {
      retailer_name: z.string().optional().describe("Shop or retailer name printed on the bill"),
      vendor_name: z.string().optional().describe("Same as retailer_name, when the bill names the shop as the seller"),
      gstin: z.string().optional(),
      invoice_number: z.string(),
      invoice_date: z.string().describe("YYYY-MM-DD or DD/MM/YYYY"),
      line_items: z.array(lineSchema).min(1),
      discount_percent: z.number().optional(),
      discount_amount: z.number().optional().describe("Discount in rupees. Used when both percent and amount are sent."),
      stated_total: z.number().optional().describe("Total printed on the bill. Kairo warns if it does not match."),
      notes: z.string().optional(),
    },
    async (args) => {
      try {
        const saved = await ingestConfirmedInvoice(actor, args);
        return textResult({
          ...saved,
          url: `${origin}${saved.path}`,
          documentsUrl: `${origin}/documents`,
          next: saved.duplicate
            ? "This invoice is already in Kairo. Open the url to review it."
            : "Open the url, check the retailer table, then approve to create the draft order.",
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "list_invoices",
    "List documents in this Kairo workspace, optionally filtered by retailer name or status (uploaded, in_review, populated, extraction_failed).",
    {
      retailer: z.string().optional(),
      status: z.string().optional(),
    },
    async (args) => {
      try {
        const invoices = await listInvoices(actor, args);
        return textResult({ invoices: invoices.map((invoice) => ({ ...invoice, url: `${origin}${invoice.path}` })) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_invoice",
    "Get one Kairo document by the batch id returned from add_invoice, including its retailer table and review issues.",
    { batch_id: z.string() },
    async ({ batch_id }) => {
      try {
        const invoice = await getInvoice(actor, batch_id);
        return textResult({ ...invoice, url: `${origin}${invoice.path}` });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}
