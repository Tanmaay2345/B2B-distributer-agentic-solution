import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

/** A draft order with its audit history (creation and the review changes to its lines). */
export async function GET(request: Request, { params }: Params<"orderId">) {
  const { orderId } = await params;
  return handle(() => scoped(request).order(orderId));
}
