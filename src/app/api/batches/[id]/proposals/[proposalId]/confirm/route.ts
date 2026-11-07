import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

// lastLanguage: the reply is said in the command's language (D-082); it never changes what is applied.
// `replyLanguage`: sent by tabs opened before D-094. Accepted so they keep working, and never read: the backend decides.
const Body = z.object({ confirmedValue: z.string().trim().min(1).max(20).optional(), lastLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional(), replyLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional() }).strict();

/**
 * Apply a pending proposal exactly once (retries return the same result).
 * Spoken/typed quantity or rate changes need `confirmedValue` equal to the proposed value
 * (otherwise 409 CONFIRMATION_REQUIRED, nothing changes). Body is optional for other proposals.
 */
export async function POST(request: Request, { params }: Params<"id" | "proposalId">) {
  const { id, proposalId } = await params;
  return handle(async () => {
    const raw = await request.text();
    const body = Body.parse(raw.trim() ? JSON.parse(raw) : {});
    return scoped(request).confirmProposal(id, proposalId, body);
  });
}
