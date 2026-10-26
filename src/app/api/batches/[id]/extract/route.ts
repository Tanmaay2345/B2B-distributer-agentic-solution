import { after } from "next/server";
import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";
import { ServiceError } from "@/server/service";

const Body = z.object({ allowPaid: z.boolean().optional() }).strict();

/**
 * "Read document" (D-045): start reading an uploaded document, or read it again after a failure
 * or a stuck read. The document is claimed (→ extracting) before this answers, so a second
 * click answers `started: false` with the current state instead of starting a second read.
 * A paid external reader needs `allowPaid: true` (otherwise 409 PAID_CONFIRMATION_REQUIRED, nothing changes).
 * The reading itself continues after the answer; poll GET /api/batches/:id.
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const { allowPaid } = Body.parse(await request.json().catch(() => ({})));
    const service = scoped(request);
    let started: Awaited<ReturnType<typeof service.startReading>>;
    try {
      started = await service.startReading(id, { allowPaid });
    } catch (e) {
      // Already being read, already read, or cancelled: report the real state; nothing was started.
      if (e instanceof ServiceError && e.code === "INVALID_STATE") return { ...(await service.view(id)), started: false };
      throw e;
    }
    after(() => started.finish().catch((err) => console.error("background extraction", err instanceof Error ? err.message : "unknown")));
    return { ...(await service.view(id)), started: true };
  });
}
