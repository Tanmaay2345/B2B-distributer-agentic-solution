import { after } from "next/server";
import { assertBodySize, handle, readForm } from "@/server/http";
import { scoped } from "@/server/route";
import { MAX_PDF_BYTES, ServiceError } from "@/server/service";

/** List this organisation's uploaded documents (summaries). */
export async function GET(request: Request) {
  return handle(async () => {
    const batches = await scoped(request).list();
    return {
      batches: batches.map((b) => ({
        id: b.id,
        createdAt: b.createdAt,
        status: b.status,
        originalName: b.document.originalName,
        demo: b.extraction?.demo ?? false,
        retailerCount: b.review?.groups.length ?? 0,
        rowCount: b.review?.rows.length ?? 0,
      })),
    };
  });
}

/** Upload a salesperson document; extraction continues in the background (poll GET /api/batches/:id). */
export async function POST(request: Request) {
  return handle(async () => {
    const service = scoped(request);
    assertBodySize(request, MAX_PDF_BYTES);
    const form = await readForm(request);
    const file = form.get("file");
    if (!(file instanceof File)) throw new ServiceError("EMPTY_FILE", "Choose a file to upload.");
    if (file.size > MAX_PDF_BYTES) throw new ServiceError("FILE_TOO_LARGE", "The file is too large.");
    const batch = await service.upload({ bytes: new Uint8Array(await file.arrayBuffer()), originalName: file.name });
    after(() => service.runExtraction(batch.id).catch((e) => console.error("background extraction", e instanceof Error ? e.message : "unknown")));
    return { batchId: batch.id, status: batch.status };
  });
}
