import { z } from "zod";
import { ReviewOpSchema } from "@/domain/review";
import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

const Body = z.object({
  op: ReviewOpSchema,
  expectedRevision: z.number().int().nonnegative(),
  /** Optional idempotency key: a retried request with the same key is not applied twice. */
  requestId: z.string().min(8).max(80).optional(),
});

/**
 * Manual correction by ids (same op allowlist and audit trail as voice changes).
 * Field edits apply immediately → the updated batch view.
 * Destructive edits (delete/move line, remove retailer) are NOT applied: the response is
 * { status: "proposal_created", proposal } and the change needs
 * POST /api/batches/:id/proposals/:proposalId/confirm.
 */
export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const body = Body.parse(await request.json());
    const service = scoped(request);
    const result = await service.submitEdit(id, body.op, body.expectedRevision, body.requestId);
    if (result.status === "proposal_created") return result;
    return { status: "applied", replayed: result.replayed, ...(await service.view(id)) };
  });
}
