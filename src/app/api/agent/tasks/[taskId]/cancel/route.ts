import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

const Body = z.object({ requestId: z.string().min(8).max(80).optional() }).strict();

/** Cancel the task (idempotent). An open proposed change is withdrawn; completed steps are reported. */
export async function POST(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => {
    const raw = await request.text();
    return scopedAgent(request).cancel(taskId, Body.parse(raw.trim() ? JSON.parse(raw) : {}));
  });
}
