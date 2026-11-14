import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/**
 * Batch state (job status), review data, issues, approval proposal, drafts, metrics, and the progress events of its
 * reading (D-124). READ-ONLY (D-144): checking a document never runs or resumes its job — the backend's scheduler does
 * that (POST /api/internal/jobs/tick), whether or not anyone is looking. Before D-144 a check of a document being read
 * also resumed its job after answering (D-117), which made progress depend on someone keeping the page open.
 */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => scoped(request).view(id));
}
