import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

// Optional (D-082): the reply is said in the command's language.
// `replyLanguage`: sent by tabs opened before D-094. Accepted so they keep working, and never read: the backend decides.
const Body = z.object({ lastLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional(), replyLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional() }).strict();

export async function POST(request: Request, { params }: Params<"id" | "proposalId">) {
  const { id, proposalId } = await params;
  return handle(async () => {
    return scoped(request).rejectProposal(id, proposalId, Body.parse(await request.json().catch(() => ({})))); // a missing body still rejects
  });
}
