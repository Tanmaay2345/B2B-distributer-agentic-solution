import { handle } from "@/server/http";
import { scoped, type Params } from "@/server/route";

export async function POST(request: Request, { params }: Params<"id">) {
  const { id } = await params;
  return handle(async () => {
    const service = scoped(request);
    await service.startManualEntry(id);
    return service.view(id);
  });
}
