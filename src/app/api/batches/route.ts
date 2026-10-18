import { after } from "next/server";
import { getService } from "@/server/container";
import { handle } from "@/server/http";
import { MAX_PDF_BYTES, ServiceError } from "@/server/service";

export async function GET() {
  return handle(async () => {
    const batches = await getService().list();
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

/** Upload a salesperson document; extraction continues in the background. */
export async function POST(request: Request) {
  return handle(async () => {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new ServiceError("EMPTY_FILE", "Choose a file to upload.");
    if (file.size > MAX_PDF_BYTES) throw new ServiceError("FILE_TOO_LARGE", "The file is too large.");
    const service = getService();
    const batch = await service.upload({ bytes: new Uint8Array(await file.arrayBuffer()), originalName: file.name });
    after(() => service.runExtraction(batch.id).catch((e) => console.error("background extraction", e)));
    return { batchId: batch.id };
  });
}
