import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z
  .object({
    text: z.string().trim().min(1).max(300),
    // The conversation's language, kept when the question gives no language signal (D-082).
    lastLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional(),
  })
  .strict();

/**
 * D-127: a question about the document's processing ("how many shops?", "is it saved?"), answered from its stored
 * progress events and the app's fixed rules. Read-only: changes nothing, calls no provider.
 * data: { question, text, lang, language }.
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => scoped(request).askProgress(id, Body.parse(await request.json())));
}
