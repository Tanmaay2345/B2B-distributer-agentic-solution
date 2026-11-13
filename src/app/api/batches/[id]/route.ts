import { after } from "next/server";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/**
 * Batch state (job status), review data, issues, approval proposal, drafts, metrics.
 * With durable jobs on (D-117), a check of a document that is being read also resumes its job when a step is due or was
 * left by an interrupted request, after the answer is sent. It never changes the answer and does nothing otherwise.
 */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const service = scoped(request);
    const view = await service.view(id);
    if (view.batch.status === "extracting") {
      try {
        after(() => service.recoverJobs(id).catch((e) => console.error("job recovery", e instanceof Error ? e.name : "unknown")));
      } catch {
        // Outside a request (scripts): the answer matters; the recovery can wait for the next check.
      }
    }
    return view;
  });
}
