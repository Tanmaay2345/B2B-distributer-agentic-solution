import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z.object({ value: z.string().trim().min(1).max(20) }).strict();

/**
 * Correct the number of a pending spoken/typed quantity or rate change. Returns a new
 * proposal (the old one is superseded); nothing is applied until it is confirmed.
 */
export async function POST(request: Request, { params }: Params<"id" | "proposalId">) {
  const { id, proposalId } = await params;
  return handle(async () => scoped(request).correctProposal(id, proposalId, Body.parse(await request.json()).value));
}
