import { z } from "zod";
import { handle } from "@/server/http";
import { scopedAgent } from "@/server/route";

const Body = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    transcriptionId: z.string().min(1).max(80).optional(),
    requestId: z.string().min(8).max(80).optional(),
  })
  .strict()
  .refine((b) => Boolean(b.text) !== Boolean(b.transcriptionId), { message: "Send exactly one of text or transcriptionId." });

/** Your recent agent tasks (newest first). */
export async function GET(request: Request) {
  return handle(async () => ({ tasks: await scopedAgent(request).list() }));
}

/**
 * Start an agent task from typed text or a voice transcription (D-034). Returns the task;
 * it stops at "awaiting_plan_confirmation" (or a question) — nothing is executed before you confirm.
 */
export async function POST(request: Request) {
  return handle(async () => scopedAgent(request).start(Body.parse(await request.json())));
}
