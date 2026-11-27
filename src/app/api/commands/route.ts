import { z } from "zod";
import { handle } from "@/server/http";
import { scoped } from "@/server/route";

const Body = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    transcriptionId: z.string().min(1).max(80).optional(),
    requestId: z.string().min(8).max(80).optional(),
    context: z
      .object({ batchId: z.string().min(1).max(80).optional(), focusedRowId: z.string().min(1).max(80).optional(), conversationId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), timeZone: z.string().regex(/^[A-Za-z0-9_+\-/]{1,64}$/).optional() })
      .strict()
      .optional(),
  })
  .strict()
  .refine((b) => Boolean(b.text) !== Boolean(b.transcriptionId), { message: "Send exactly one of text or transcriptionId." });

/**
 * A typed or spoken command from Upload, Documents or a document not yet in review (D-046).
 * Never changes data itself. data.status: "navigate" | "read_offered" | "agent_task" |
 * "needs_document" | "info" | "unsupported" | "upload_requested" | "upload_clarification" (D-152), or — for a document in review — everything
 * POST /api/batches/:id/commands answers (proposals still need the employee's confirmation).
 */
export async function POST(request: Request) {
  return handle(async () => scoped(request).interpretWorkspaceCommand(Body.parse(await request.json())));
}
