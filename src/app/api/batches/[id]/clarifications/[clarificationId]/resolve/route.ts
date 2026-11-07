import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

// `directApply` (voice-first screen, D-079): the number already heard is shown filled in, not asked to be typed.
// `replyLanguage`: sent by tabs opened before D-094. Accepted so they keep working, and never read: the backend decides.
const Body = z.object({ candidateId: z.string().min(1).max(80), directApply: z.boolean().optional(), lastLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional(), replyLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional() }).strict();

/**
 * Answer a clarification by choosing one of its candidates. Returns a proposal (still
 * needs confirmation) or a follow-up clarification; never applies a change (OPEN-Q44).
 */
export async function POST(request: Request, { params }: Params<"id" | "clarificationId">) {
  const { id, clarificationId } = await params;
  return handle(async () => {
    const body = Body.parse(await request.json());
    return scoped(request).resolveClarification(id, clarificationId, body.candidateId, { prefill: body.directApply, lastLanguage: body.lastLanguage });
  });
}
