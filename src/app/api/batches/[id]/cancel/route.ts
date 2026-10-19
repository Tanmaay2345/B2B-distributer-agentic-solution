import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/**
 * Cancel an upload (soft cancel, D-027). Idempotent: repeating the request returns the
 * same success with `alreadyCancelled: true` and changes nothing (P-026).
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const service = scoped(request);
    const { alreadyCancelled } = await service.cancelUpload(id);
    return { status: "cancelled", alreadyCancelled, ...(await service.view(id)) };
  });
}
