import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Propose restoring the value recorded before an audited field correction (needs confirmation). */
export async function POST(request: Request, { params }: Params<"id" | "eventId">) {
  const { id, eventId } = await params;
  return handle(() => scoped(request).proposeRevert(id, eventId));
}
