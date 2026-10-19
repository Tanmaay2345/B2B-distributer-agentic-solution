import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Batch state (job status), review data, issues, approval proposal, drafts, metrics. */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(() => scoped(request).view(id));
}
