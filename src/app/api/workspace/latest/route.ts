import { handle } from "@/server/http";
import { scoped } from "@/server/route";

/** The documents list and the latest document's screen, in one request (D-087). */
export async function GET(request: Request) {
  return handle(() => scoped(request).latestWorkspace());
}
