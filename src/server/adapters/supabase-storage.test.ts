import { describe, expect, it } from "vitest";
import { SupabaseDocumentStorage, type StorageBucket } from "./supabase-storage";

/** In-memory stand-in for a Supabase Storage bucket with its documented behaviour (no network). */
function fakeBucket(fail: Partial<Record<"upload" | "download" | "remove", boolean>> = {}) {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const bucket: StorageBucket = {
    async upload(path, body, options) {
      if (fail.upload) return { error: { message: "Service unavailable", statusCode: "503" } };
      if (objects.has(path) && !options.upsert) return { error: { message: "The resource already exists", statusCode: "409" } };
      objects.set(path, { bytes: body, contentType: options.contentType });
      return { error: null };
    },
    async download(path) {
      const o = objects.get(path);
      if (fail.download || !o) return { data: null, error: { message: "Object not found", statusCode: "404" } };
      return { data: new Blob([new Uint8Array(o.bytes)], { type: o.contentType }), error: null };
    },
    async remove(paths) {
      if (fail.remove) return { error: { message: "Service unavailable", statusCode: "503" } };
      for (const p of paths) objects.delete(p);
      return { error: null };
    },
  };
  return { bucket, objects };
}

describe("Supabase Storage documents", () => {
  it("stores, reads and removes a document under its storage key with the right content type", async () => {
    const { bucket, objects } = fakeBucket();
    const storage = new SupabaseDocumentStorage(bucket);
    await storage.put("3f1c2a7e-0000-4000-8000-000000000001.pdf", new Uint8Array([1, 2, 3]));
    expect(objects.get("3f1c2a7e-0000-4000-8000-000000000001.pdf")?.contentType).toBe("application/pdf");
    expect([...(await storage.get("3f1c2a7e-0000-4000-8000-000000000001.pdf"))]).toEqual([1, 2, 3]);
    await storage.delete("3f1c2a7e-0000-4000-8000-000000000001.pdf");
    expect(objects.size).toBe(0);
  });

  it("never overwrites an existing document, and reports failures instead of pretending success", async () => {
    const storage = new SupabaseDocumentStorage(fakeBucket().bucket);
    await storage.put("a.png", new Uint8Array([1]));
    await expect(storage.put("a.png", new Uint8Array([2]))).rejects.toThrow(/409/);
    expect([...(await storage.get("a.png"))]).toEqual([1]);
    await expect(new SupabaseDocumentStorage(fakeBucket({ upload: true }).bucket).put("b.png", new Uint8Array([1]))).rejects.toThrow(/503/);
    await expect(storage.get("missing.png")).rejects.toThrow(/404/);
  });

  it("refuses keys that are not a plain id with an allowed extension (no path traversal)", async () => {
    const storage = new SupabaseDocumentStorage(fakeBucket().bucket);
    for (const key of ["../other-org/x.png", "a/b.png", "x.exe", ""]) await expect(storage.put(key, new Uint8Array([1]))).rejects.toThrow(/Invalid storage key/);
  });
});
