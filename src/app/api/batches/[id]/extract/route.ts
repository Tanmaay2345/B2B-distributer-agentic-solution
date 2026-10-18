import { after } from "next/server";
import { getService } from "@/server/container";
import { handle } from "@/server/http";

/** Retry extraction after a failure. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(async () => {
    const service = getService();
    const { batch } = await service.view(id);
    if (batch.status !== "extraction_failed") {
      return service.view(id);
    }
    after(() => service.runExtraction(id).catch((e) => console.error("background extraction", e)));
    return { ...(await service.view(id)), retrying: true };
  });
}
