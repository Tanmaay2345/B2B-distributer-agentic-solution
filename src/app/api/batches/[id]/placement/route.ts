import { z } from "zod";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z
  .object({
    /** The retailer section asked about, or null for lines tied to no retailer. */
    target: z.string().nullable(),
    choice: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("known"), name: z.string().min(1).max(200) }).strict(),
      z.object({ kind: z.literal("document"), groupId: z.string().min(1) }).strict(),
      z.object({ kind: z.literal("new"), name: z.string().max(200).optional() }).strict(),
    ]),
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();

/** The employee says which store part of a document belongs to (D-083). Nothing is approved; a repeat changes nothing. */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => scoped(request).answerPlacement(id, Body.parse(await request.json())));
}
