import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** The immutable extraction result exactly as the provider returned it (null until extraction completes). */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => ({ extraction: await scoped(request).extraction(id) }));
}
