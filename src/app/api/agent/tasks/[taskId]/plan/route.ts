import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z
  .object({
    revision: z.number().int().min(0),
    requestId: z.string().min(8).max(80).optional(),
    allowPaidExtraction: z.boolean().optional(),
    /** The documents to process (from the plan); omitted = all offered documents. */
    batchIds: z.array(z.string().min(1).max(80)).max(100).optional(),
  })
  .strict();

/**
 * Confirm the shown plan for the selected documents and run it. Paid reading happens only with
 * allowPaidExtraction: true. Unselected documents are not touched.
 */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).confirmPlan(taskId, Body.parse(await request.json())));
}
