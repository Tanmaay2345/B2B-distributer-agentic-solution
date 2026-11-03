import { assertBodySize, handle, readForm } from "@/server/http";
import { authenticated, scoped } from "@/server/route";
import { tooLargeMessage } from "@/domain/upload";
import { validateReview } from "@/domain/validation";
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
        // Review status for the Records overview (D-072): computed from the same validation as the review screen; not stored.
        blockingCount: b.status === "in_review" && b.review ? validateReview(b.review).filter((i) => i.severity === "blocking").length : 0,
      })),
    };
  });
}

/**
 * Upload a salesperson document: authenticate, validate, store the file and record the
 * document as "uploaded". Reading is NOT started here — an upload must never trigger a
 * (possibly paid) extraction on its own; it is started separately (POST …/:id/extract).
 */
export async function POST(request: Request) {
  return handle(async () => {
    const service = await authenticated(request); // before the body is read
    assertBodySize(request, MAX_PDF_BYTES, tooLargeMessage(null, null));
    const form = await readForm(request);
    const file = form.get("file");
    if (!(file instanceof File)) throw new ServiceError("EMPTY_FILE", "Choose a file to upload.");
    if (file.size > MAX_PDF_BYTES) throw new ServiceError("FILE_TOO_LARGE", tooLargeMessage(file.size, file.type === "application/pdf" ? "PDF" : null));
    const batch = await service.upload({ bytes: new Uint8Array(await file.arrayBuffer()), originalName: file.name });
    return { batchId: batch.id, status: batch.status };
  });
}
