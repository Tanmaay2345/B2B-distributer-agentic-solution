import { after } from "next/server";
import { getService } from "@/server/container";
import { handle } from "@/server/http";

/** Retry extraction after a failure, or after an extraction got stuck (crash/restart). */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(async () => {
    const service = getService();
    if (!(await service.view(id)).canRetryExtraction) {
      return service.view(id);
    }
    after(() => service.runExtraction(id).catch((e) => console.error("background extraction", e)));
    return { ...(await service.view(id)), retrying: true };
  });
}
