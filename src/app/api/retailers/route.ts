import { handle } from "@/server/http";
import { scoped } from "@/server/route";

/**
 * Retailers named in this organisation's draft orders and documents in review, with their orders and documents (D-062).
 * With drafts saved at validation (D-120, LIVE_DRAFTS on), also the retailer records the Persistence Service saved.
 */
export async function GET(request: Request) {
  return handle(async () => {
    const service = scoped(request);
    const [retailers, persisted] = await Promise.all([service.retailers(), service.persisted()]);
    return { retailers, ...(persisted ? { records: persisted.retailers } : {}) };
  });
}
