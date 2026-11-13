import { handle } from "@/server/http";
import { scoped } from "@/server/route";

/**
 * This organisation's draft orders (one per retailer per approved document) and the documents still in review.
 * With drafts saved at validation (D-120, LIVE_DRAFTS on), also every saved draft with its review state.
 */
export async function GET(request: Request) {
  return handle(async () => {
    const service = scoped(request);
    const [orders, persisted] = await Promise.all([service.orders(), service.persisted()]);
    return { ...orders, ...(persisted ? { drafts: persisted.drafts } : {}) };
  });
}
