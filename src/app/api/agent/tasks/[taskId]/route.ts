import { handle } from "@/server/http";
import { scopedAgent, type Params } from "@/server/route";

/** Current state of one of your agent tasks. */
export async function GET(request: Request, { params }: Params<"taskId">) {
  const { taskId } = await params;
  return handle(async () => scopedAgent(request).get(taskId));
}
