import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Drop an open clarification (idempotent). Nothing else changes. */
export async function POST(request: Request, { params }: Params<"id" | "clarificationId">) {
  const { id, clarificationId } = await params;
  return handle(() => scoped(request).cancelClarification(id, clarificationId));
}
