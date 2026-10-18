import { z } from "zod";
import { getService } from "@/server/container";
import { handle } from "@/server/http";

const Body = z.object({ revision: z.number().int().nonnegative() });

/** Explicit approval: populate one order-entry form per retailer (idempotent per revision). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(async () => getService().confirm(id, Body.parse(await req.json()).revision));
}
