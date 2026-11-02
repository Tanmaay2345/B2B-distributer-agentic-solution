import { handle } from "@/server/http";
import { scoped } from "@/server/route";

/** Retailers named in this organisation's draft orders and documents in review, with their orders and documents (D-062). */
export async function GET(request: Request) {
  return handle(async () => ({ retailers: await scoped(request).retailers() }));
}
