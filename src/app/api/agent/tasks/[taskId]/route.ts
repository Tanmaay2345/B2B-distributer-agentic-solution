import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

/**
 * Current state of one of your agent tasks, with the backend's progress events for the documents it is still working
 * on (D-143). READ-ONLY (D-144): observing a task never advances it or its jobs — the scheduler does that, whether or
 * not anyone is watching. A conversation that reconnects simply reads the same task again.
 */
export async function GET(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).get(taskId));
}
