import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z
  .object({
    revision: z.number().int().min(0),
    requestId: z.string().min(8).max(80).optional(),
    action: z.enum(["read", "manual"]),
    allowPaidExtraction: z.boolean().optional(),
  })
  .strict();

/**
 * Recover one document of the task without restarting it: "read" retries reading (never reads
 * twice — a result that arrived meanwhile is used), "manual" starts manual entry.
 */
export async function POST(request: Request, { params }: Params<"taskId" | "batchId">) {
  const { taskId, batchId } = await params;
  return handle(async () => scopedAgent(request).recoverDocument(taskId, { ...Body.parse(await request.json()), batchId }));
}
