import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

export async function POST(request: Request, { params }: Params<"id" | "proposalId">) {
  const { id, proposalId } = await params;
  return handle(() => scoped(request).rejectProposal(id, proposalId));
}
