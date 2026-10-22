import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z
  .object({
    revision: z.number().int().min(0),
    requestId: z.string().min(8).max(80).optional(),
    decision: z.enum(["confirm", "decline"]),
    confirmedValue: z.string().trim().min(1).max(20).optional(),
  })
  .strict();

/** Confirm (with the exact number, for quantities) or decline the change the agent proposed. */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).decideChange(taskId, Body.parse(await request.json())));
}
