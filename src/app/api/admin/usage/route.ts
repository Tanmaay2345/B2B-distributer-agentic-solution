import { handle } from "@/server/http";
import { scoped } from "@/server/route";

/** Paid reading usage against the configured limits, for an administrator (D-085). Counts only. */
export async function GET(request: Request) {
  return handle(() => scoped(request).usageReport());
}
