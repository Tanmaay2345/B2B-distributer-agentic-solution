import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/**
 * The caller's undecided proposals for this document (restored after a page reload).
 * `closed` lists proposals that expired or went stale since they were made; they
 * were not applied and can no longer be. Never applies anything.
 */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(() => scoped(request).openProposals(id));
}
