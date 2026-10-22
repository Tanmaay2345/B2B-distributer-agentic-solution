import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z
  .object({
    revision: z.number().int().min(0),
    requestId: z.string().min(8).max(80).optional(),
    documents: z.array(z.object({ batchId: z.string().min(1).max(80), revision: z.number().int().min(0) }).strict()).max(50),
  })
  .strict();

/**
 * Approve the selected documents through the existing approval (one draft order per
 * retailer each). Each document carries the revision you were shown; a changed one is refused.
 */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).approve(taskId, Body.parse(await request.json())));
}
