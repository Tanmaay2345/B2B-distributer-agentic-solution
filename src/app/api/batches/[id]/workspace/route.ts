import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** Everything one document's screen opens with, in one request (D-087). Same access check as each part alone. */
export async function GET(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(() => scoped(request).workspace(id));
}
