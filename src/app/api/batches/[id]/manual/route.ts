import { getService } from "@/server/container";
import { handle } from "@/server/http";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handle(async () => {
    await getService().startManualEntry(id);
    return getService().view(id);
  });
}
