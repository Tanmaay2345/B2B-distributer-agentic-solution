import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z.object({ revision: z.number().int().min(0), requestId: z.string().min(8).max(80).optional(), questionId: z.string().min(1).max(80), answer: z.string().trim().min(1).max(200) }).strict();

/** Answer the agent's open question ("skip" leaves the item for manual review). */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).answer(taskId, Body.parse(await request.json())));
}
