import { z } from "zod";
import { handle } from "@/server/http";
import { scoped } from "@/server/route";

const Body = z
  .object({
    token: z.string().min(16).max(2000),
    event: z.enum(["picker_opened", "file_selected", "cancelled", "timed_out", "folder_access_requested", "folder_access_granted", "folder_access_denied", "search_completed", "candidate_confirmed", "candidate_rejected", "fallback_picker"]),
    // D-153: a search's result in counts only — never a file or folder name (the server never sees either).
    summary: z
      .object({ folders: z.number().int().min(0).max(100), filesVisited: z.number().int().min(0).max(100_000), candidates: z.number().int().min(0).max(50), decision: z.enum(["one", "several", "none"]), truncated: z.boolean() })
      .strict()
      .optional(),
  })
  .strict();

/**
 * D-152: the page reports what happened to a voice upload action after the server issued it — the person's click
 * opened the picker, a file was chosen, the picker was cancelled, or nobody chose a file in time. The action must be
 * this caller's; a cancel or a time-out is accepted after expiry too (it only ends the action). Nothing is stored or
 * changed: the answer confirms the action and event, and the line is logged with ids only (no names, no file).
 */
export async function POST(request: Request) {
  return handle(async () => scoped(request).acknowledgeUploadAction(Body.parse(await request.json())));
}
