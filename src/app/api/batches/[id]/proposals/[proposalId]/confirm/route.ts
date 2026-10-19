import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Apply a pending proposal exactly once (retries return the same result). */
export async function POST(request: Request, { params }: Params<"id" | "proposalId">) {
  const { id, proposalId } = await params;
  return handle(() => scoped(request).confirmProposal(id, proposalId));
}
