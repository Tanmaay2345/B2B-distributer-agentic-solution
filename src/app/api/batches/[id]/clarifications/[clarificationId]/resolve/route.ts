import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z.object({ candidateId: z.string().min(1).max(80) }).strict();

/**
 * Answer a clarification by choosing one of its candidates. Returns a proposal (still
 * needs confirmation) or a follow-up clarification; never applies a change (OPEN-Q44).
 */
export async function POST(request: Request, { params }: Params<"id" | "clarificationId">) {
  const { id, clarificationId } = await params;
  return handle(async () => scoped(request).resolveClarification(id, clarificationId, Body.parse(await request.json()).candidateId));
}
