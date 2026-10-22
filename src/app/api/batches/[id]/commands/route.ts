import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    transcriptionId: z.string().min(1).max(80).optional(),
    requestId: z.string().min(8).max(80).optional(),
    context: z.object({ focusedRowId: z.string().min(1).max(80).optional() }).strict().optional(),
  })
  .strict()
  .refine((b) => Boolean(b.text) !== Boolean(b.transcriptionId), { message: "Send exactly one of text or transcriptionId." });

/**
 * Interpret a typed or transcribed instruction (never applies anything).
 * data.status: "proposal_created" | "clarification_required" | "unsupported" | "answer" | "approval_requested".
 * `context.focusedRowId` is the line selected on screen, used for "this product".
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => scoped(request).interpretCommand(id, Body.parse(await request.json())));
}
