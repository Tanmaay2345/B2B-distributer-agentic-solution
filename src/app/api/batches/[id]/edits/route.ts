import { z } from "zod";
import { ReviewOpSchema } from "@/domain/review";
import { getService } from "@/server/container";
import { handle } from "@/server/http";

const Body = z.object({ op: ReviewOpSchema, expectedRevision: z.number().int().nonnegative() });

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(async () => {
    const body = Body.parse(await req.json());
    await getService().edit(id, body.op, body.expectedRevision);
    return getService().view(id);
  });
}
