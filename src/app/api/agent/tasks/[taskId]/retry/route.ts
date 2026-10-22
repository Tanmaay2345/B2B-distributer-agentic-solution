import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z.object({ revision: z.number().int().min(0).optional(), requestId: z.string().min(8).max(80).optional() }).strict();

/** Retry a failed, partly completed or interrupted task: documents are re-read and a new plan is shown. */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).retry(taskId, Body.parse(await request.json())));
}
