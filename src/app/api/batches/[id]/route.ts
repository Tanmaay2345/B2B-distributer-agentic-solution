import { getService } from "@/server/container";
import { handle } from "@/server/http";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(() => getService().view(id));
}
