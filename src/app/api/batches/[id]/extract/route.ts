import { after } from "next/server";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Retry extraction after a failure, or after an extraction got stuck (crash/restart). */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const service = scoped(request);
    const view = await service.view(id);
    if (!view.canRetryExtraction) return { ...view, retrying: false };
    after(() => service.runExtraction(id).catch((e) => console.error("background extraction", e instanceof Error ? e.message : "unknown")));
    return { ...view, retrying: true };
  });
}
