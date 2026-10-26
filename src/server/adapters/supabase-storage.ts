import type { DocumentStorage } from "../ports";

/**
 * Uploaded documents in the private Supabase Storage bucket `documents` (D-042).
 * The object name is the document's storage key (`<batchId>.<ext>`), which the
 * `batches` table also holds, so the bucket's read policy can find the owning
 * organisation. Written only by the server with the project's secret key; browsers
 * get files through GET /api/batches/:id/document.
 */

/** The part of `supabase.storage.from(bucket)` this adapter uses (lets tests inject a fake; no network). */
export interface StorageBucket {
  upload(path: string, body: Uint8Array, options: { contentType: string; upsert: boolean; cacheControl?: string }): Promise<{ error: StorageFailure | null }>;
  download(path: string): Promise<{ data: Blob | null; error: StorageFailure | null }>;
  remove(paths: string[]): Promise<{ error: StorageFailure | null }>;
}
type StorageFailure = { message: string; statusCode?: string | number; status?: number };

const CONTENT_TYPE: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf" };
const SAFE_KEY = /^[a-zA-Z0-9-]+\.(jpg|png|webp|pdf)$/;

export class StorageError extends Error {
  override name = "StorageError";
}

export class SupabaseDocumentStorage implements DocumentStorage {
  constructor(private bucket: StorageBucket) {}

  private check(key: string): string {
    if (!SAFE_KEY.test(key)) throw new Error("Invalid storage key");
    return CONTENT_TYPE[key.split(".").pop()!];
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const contentType = this.check(key);
    // upsert: false — like the local adapter, an existing document is never overwritten.
    const { error } = await this.bucket.upload(key, bytes, { contentType, upsert: false, cacheControl: "no-store" });
    if (error) throw new StorageError(`Could not store the document (${error.statusCode ?? error.status ?? "error"}): ${error.message}`);
  }

  async get(key: string): Promise<Uint8Array> {
    this.check(key);
    const { data, error } = await this.bucket.download(key);
    if (error || !data) throw new StorageError(`Could not read the stored document (${error?.statusCode ?? error?.status ?? "missing"}).`);
    return new Uint8Array(await data.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    this.check(key);
    const { error } = await this.bucket.remove([key]);
    if (error) throw new StorageError(`Could not remove the document: ${error.message}`);
  }
}
