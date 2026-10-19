import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z.object({ revision: z.number().int().nonnegative() });

/** Explicit approval: one draft order per retailer (idempotent per revision). Never finalises or invoices. */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => scoped(request).confirm(id, Body.parse(await request.json()).revision));
}
