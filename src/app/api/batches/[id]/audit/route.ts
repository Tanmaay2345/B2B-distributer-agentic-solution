import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Append-only audit history of this document and its drafts. */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => ({ events: await scoped(request).audit(id) }));
}
