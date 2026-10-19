import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z.object({ action: z.unknown(), requestId: z.string().min(8).max(80).optional() });

/**
 * Validate a structured manual action and store a dry-run proposal (nothing changes yet).
 * data.status: "proposal_created" | "clarification_required". Invalid → VALIDATION_FAILED with fieldErrors.
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const body = Body.parse(await request.json());
    return scoped(request).previewAction(id, body.action, "manual", body.requestId);
  });
}
