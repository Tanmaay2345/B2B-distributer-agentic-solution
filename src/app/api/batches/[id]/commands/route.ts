import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    transcriptionId: z.string().min(1).max(80).optional(),
    // A command spoken with pauses, recorded in parts (D-081): its transcriptions in order.
    transcriptionIds: z.array(z.string().min(1).max(80)).min(1).max(8).optional(),
    requestId: z.string().min(8).max(80).optional(),
    context: z
      .object({
        focusedRowId: z.string().min(1).max(80).optional(),
        // What the previous command was about (D-079): names as the server returned them; resolved again here.
        carry: z
          .object({
            action: z.enum(["update", "add", "remove", "move"]).optional(),
            retailer: z.string().max(120).optional(),
            product: z.string().max(120).optional(),
            field: z.enum(["quantity", "selling_rate", "unit"]).optional(),
            value: z.string().max(20).optional(),
            unit: z.string().max(30).optional(),
            toRetailer: z.string().max(120).optional(),
          })
          .strict()
          .optional(),
        // A number the employee chose on screen from the ones offered (D-079).
        chosenValue: z.string().regex(/^\d+(?:\.\d+)?$/).max(20).optional(),
        // The previous reply's language, kept when this command gives no language signal (D-082).
        lastLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional(),
        // Sent by a button, not spoken: the conversation keeps its language (D-094).
        tapped: z.boolean().optional(),
        // The two quantities on screen: these words are a spoken answer, and only one of them can come of it (D-096).
        offered: z.array(z.string().regex(/^\d+(?:\.\d+)?$/).max(20)).length(2).optional(),
        // D-156: a voice upload or search said in a document's assistant: the conversation and the person's timezone.
        conversationId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
        timeZone: z.string().regex(/^[A-Za-z0-9_+\-/]{1,64}$/).optional(),
      })
      .strict()
      .optional(),
    // Voice-first screen (D-079): a complete, unambiguous, clearly heard change is applied without a second confirmation.
    directApply: z.boolean().optional(),
    // Retailers (D-097): read the same way, but never saved without the employee's confirmation.
    confirmFirst: z.boolean().optional(),
    // `replyLanguage`: sent by tabs opened before D-094. Accepted so they keep working, and never read: the backend decides.
    replyLanguage: z.enum(["en", "hi", "hinglish", "pa", "pa-en"]).optional(),
  })
  .strict()
  .refine((b) => [b.text, b.transcriptionId, b.transcriptionIds].filter(Boolean).length === 1, { message: "Send exactly one of text, transcriptionId or transcriptionIds." });

/**
 * Interpret a typed or transcribed instruction. Applies nothing, except with `directApply` (voice-first screen, D-079):
 * a quantity/rate/unit change, an addition or an undo whose every part is clear is applied and audited at once.
 * data.status: "proposal_created" | "applied" | "ask" | "clarification_required" | "unsupported" | "answer" | "approval_requested".
 * `context.focusedRowId` is the line selected on screen, used for "this product"; `context.carry` the previous command.
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  // D-156: a voice upload or search said in this document's assistant is answered too (strict upload words only).
  return handle(async () => scoped(request).interpretCommandOrUpload(id, Body.parse(await request.json())));
}
