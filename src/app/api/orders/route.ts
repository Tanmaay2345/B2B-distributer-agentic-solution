import { handle } from "@/server/http";
import { scoped } from "@/server/route";

/** This organisation's draft orders (one per retailer per approved document) and the documents still in review. */
export async function GET(request: Request) {
  return handle(() => scoped(request).orders());
}
