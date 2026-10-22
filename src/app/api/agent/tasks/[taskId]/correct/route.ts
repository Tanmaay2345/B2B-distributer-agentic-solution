import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z
  .object({
    revision: z.number().int().min(0),
    requestId: z.string().min(8).max(80).optional(),
    batchId: z.string().min(1).max(80),
    text: z.string().trim().min(1).max(500),
  })
  .strict();

/**
 * A typed correction for one document of the task, through the existing command parser. Returns
 * the task waiting for confirmation of the proposed change — nothing is applied by this call.
 */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).correct(taskId, Body.parse(await request.json())));
}
