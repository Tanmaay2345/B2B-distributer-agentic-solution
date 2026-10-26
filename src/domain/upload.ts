// Upload limits shared by the server (authoritative check on the file's bytes) and the
// browser (early feedback before sending). Pure: no I/O. DESIGN.md §B.0.3 step 1.

/**
 * One limit for every document: 4 MB (D-057). Uploads go through a server function, and Vercel
 * refuses request bodies above 4.5 MB before the app sees them; 4 MB plus the multipart framing
 * stays below that, so a too-large file always gets this app's own explanation.
 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
/** Vercel's request body limit for functions (4.5 MB); the upload limit must stay below it. */
export const PLATFORM_BODY_LIMIT_BYTES = 4.5 * 1000 * 1000;
export const MAX_IMAGE_BYTES = MAX_UPLOAD_BYTES;
export const MAX_PDF_BYTES = MAX_UPLOAD_BYTES;

const KINDS = [
  { mime: "image/jpeg", ext: ["jpg", "jpeg"], limit: MAX_IMAGE_BYTES, label: "photo" },
  { mime: "image/png", ext: ["png"], limit: MAX_IMAGE_BYTES, label: "photo" },
  { mime: "image/webp", ext: ["webp"], limit: MAX_IMAGE_BYTES, label: "photo" },
  { mime: "application/pdf", ext: ["pdf"], limit: MAX_PDF_BYTES, label: "PDF" },
] as const;

/** Value for an <input type="file" accept>. */
export const ACCEPT = KINDS.map((k) => k.mime).join(",");

export type FileCheck = { ok: true; kind: "photo" | "PDF" } | { ok: false; code: "UNSUPPORTED_TYPE" | "FILE_TOO_LARGE" | "EMPTY_FILE"; message: string };

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The one explanation for a file over the limit, in the browser and from the server (D-057). */
export function tooLargeMessage(size: number | null, kind: "photo" | "PDF" | null): string {
  const what = size === null ? "This file is larger than 4 MB" : `This file is ${mb(size)}`;
  const howTo =
    kind === "PDF"
      ? "Scan it again at 150 dpi or in black and white, or split it into one file per salesperson-day."
      : kind === "photo"
        ? "Take the photo again at a lower resolution, or save it as JPEG (it is usually much smaller)."
        : "Use a lower-resolution photo (JPEG) or a PDF scanned at 150 dpi.";
  return `${what}; the limit is 4 MB per document. ${howTo} Nothing was uploaded.`;
}

/**
 * Early check from what the browser reports (name, declared type, size). The
 * server re-checks the real bytes and may still refuse the file.
 */
export function checkFile(file: { name: string; type: string; size: number }): FileCheck {
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  const kind = KINDS.find((k) => (file.type ? k.mime === file.type : (k.ext as readonly string[]).includes(ext)));
  if (!kind) {
    const heic = /hei[cf]/.test(file.type) || ["heic", "heif"].includes(ext);
    return {
      ok: false,
      code: "UNSUPPORTED_TYPE",
      message: heic
        ? "iPhone HEIC photos are not supported. Export the photo as JPEG and upload that."
        : "Only JPEG, PNG or WEBP photos and PDF scans can be uploaded.",
    };
  }
  if (file.size === 0) return { ok: false, code: "EMPTY_FILE", message: "The file is empty." };
  if (file.size > kind.limit) {
    return { ok: false, code: "FILE_TOO_LARGE", message: tooLargeMessage(file.size, kind.label) };
  }
  return { ok: true, kind: kind.label };
}

export function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : mb(bytes);
}
