"use client";

export class ApiError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { cache: "no-store", ...init });
  } catch {
    throw new ApiError("NETWORK", "Cannot reach the server. Check your connection and retry.");
  }
  const body = await res.json().catch(() => null);
  // Every endpoint answers { ok: true, data } or { ok: false, error: { code, message, details?, fieldErrors? } }.
  if (!res.ok || !body?.ok) {
    const { code = "INTERNAL", message = "Something went wrong.", details = {}, fieldErrors } = body?.error ?? {};
    throw new ApiError(code, message, { ...details, ...(fieldErrors ? { fieldErrors } : {}) });
  }
  return body.data as T;
}

export const postJson = <T,>(path: string, data: unknown) =>
  api<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

export function formatDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

export const STATUS_LABEL: Record<string, string> = {
  uploaded: "Uploaded",
  extracting: "Extracting…",
  extraction_failed: "Extraction failed",
  in_review: "Needs review",
  populated: "Orders populated (draft)",
  cancelled: "Cancelled",
};
