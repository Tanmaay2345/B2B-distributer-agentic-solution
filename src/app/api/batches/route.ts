import { after } from "next/server";
import { assertBodySize, handle, readForm } from "@/server/http";
import { authenticated, scoped } from "@/server/route";
import { tooLargeMessage } from "@/domain/upload";
import { documentSummary } from "@/domain/batch";
import { MAX_PDF_BYTES, ServiceError } from "@/server/service";

/** List this organisation's uploaded documents (summaries). */
export async function GET(request: Request) {
  return handle(async () => {
    return { batches: (await scoped(request).listSummaries()).map(documentSummary) };
  });
}

/**
 * Upload a business document: authenticate, validate, store the file, and start reading it (D-083, replaces D-044): the
 * upload is the employee's request to read it, paid reader included, so nothing else needs asking. The paid-use ceilings
 * (D-065, D-066) still apply. When reading is refused the file stays stored and the answer says why (`readRefused`).
 * With the form field `read=later` the file is only stored, for the assistant to read (`readDeferred`).
 */
export async function POST(request: Request) {
  return handle(async () => {
    const service = await authenticated(request); // before the body is read
    assertBodySize(request, MAX_PDF_BYTES, tooLargeMessage(null, null));
    await service.checkUploadCapacity(); // the demo refuses what it could not read, before reading the body or storing anything (D-084)
    const form = await readForm(request);
    const file = form.get("file");
    if (!(file instanceof File)) throw new ServiceError("EMPTY_FILE", "Choose a file to upload.");
    if (file.size > MAX_PDF_BYTES) throw new ServiceError("FILE_TOO_LARGE", tooLargeMessage(file.size, file.type === "application/pdf" ? "PDF" : null));
    const batch = await service.upload({ bytes: new Uint8Array(await file.arrayBuffer()), originalName: file.name });
    // Store now, read later (Release Step 4, 2026-11-15): `read=later` keeps the document "uploaded" so the assistant
    // or voice agent starts its reading as a job of its own ("Aaj ke documents process karo"). Nothing is read or billed.
    if (form.get("read") === "later") return { batchId: batch.id, status: batch.status, readDeferred: true };
    try {
      const started = await service.startReading(batch.id, { allowPaid: true });
      after(() => started.finish().catch((err) => console.error("background extraction", err instanceof Error ? err.message : "unknown")));
      return { batchId: batch.id, status: started.batch.status, ...(started.jobId ? { jobId: started.jobId } : {}) };
    } catch (e) {
      if (!(e instanceof ServiceError)) console.error("reading not started", e instanceof Error ? e.message : "unknown");
      const refused = e instanceof ServiceError ? { code: e.code, message: e.message, ...(e.details?.retryAt ? { retryAt: e.details.retryAt } : {}) } : { code: "READ_NOT_STARTED", message: "Reading could not be started." };
      return { batchId: batch.id, status: batch.status, readRefused: refused };
    }
  });
}
