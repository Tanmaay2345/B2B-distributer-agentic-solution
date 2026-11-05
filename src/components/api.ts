"use client";

import { tooLargeMessage } from "@/domain/upload";

export class ApiError extends Error {
  constructor(public code: string, message: string, public details: Record<string, unknown> = {}) {
    super(message);
  }
}

/** Longest wait for an answer; the slowest call is re-reading a document with a real AI reader. */
export const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Identical reads running at the same moment share one request. Nothing is kept once it answers, so business data is
 * never served from a cache: every screen always shows what the server said just now (D-087).
 */
const reading = new Map<string, Promise<unknown>>();

export function api<T>(path: string, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  if (init) return request<T>(path, init, timeoutMs);
  const running = reading.get(path) as Promise<T> | undefined;
  if (running) return running;
  const started = request<T>(path, init, timeoutMs).finally(() => reading.delete(path));
  reading.set(path, started);
  return started;
}

async function request<T>(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...init });
  } catch (e) {
    // No answer in time is handled like a lost answer: it may have been saved, and retries reuse their request key.
    if ((e as Error)?.name === "TimeoutError") throw new ApiError("NETWORK", "The server did not answer in time.");
    throw new ApiError("NETWORK", "Cannot reach the server. Check your connection and retry.");
  }
  const body = await res.json().catch(() => null);
  if (res.status === 413 && !body?.error) throw new ApiError("FILE_TOO_LARGE", tooLargeMessage(null, null)); // platform limit (D-057)
  // Every endpoint answers { ok: true, data } or { ok: false, error: { code, message, details?, fieldErrors? } }.
  if (!res.ok || !body?.ok) {
    const { code = "INTERNAL", message = "Something went wrong.", details = {}, fieldErrors } = body?.error ?? {};
    // UNAUTHENTICATED is not redirected (D-063): the screen stays and ErrorNote offers sign-in inline.
    throw new ApiError(code, message, { ...details, ...(fieldErrors ? { fieldErrors } : {}) });
  }
  return body.data as T;
}

export const postJson = <T,>(path: string, data: unknown) =>
  api<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

/** Reads the { ok, data } / { ok: false, error } envelope of a finished request. */
function unwrap<T>(status: number, text: string): T {
  let body: { ok?: boolean; data?: T; error?: { code?: string; message?: string; details?: Record<string, unknown>; fieldErrors?: unknown } } | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  // The hosting platform can refuse an oversized body itself (Vercel: 413 without this app's JSON), D-057.
  if (status === 413 && !body?.error) throw new ApiError("FILE_TOO_LARGE", tooLargeMessage(null, null));
  if (status < 200 || status >= 300 || !body?.ok) {
    const { code = "INTERNAL", message = "Something went wrong.", details = {}, fieldErrors } = body?.error ?? {};
    // UNAUTHENTICATED is not redirected (D-063): the screen stays and ErrorNote offers sign-in inline.
    throw new ApiError(code, message, { ...details, ...(fieldErrors ? { fieldErrors } : {}) });
  }
  return body.data as T;
}

/**
 * POSTs a multipart form and reports upload progress (fetch cannot). Same envelope and
 * error codes as `api`; `fraction` is 0–1 of the request body sent so far.
 */
export function postForm<T>(path: string, form: FormData, onProgress?: (fraction: number) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      try {
        resolve(unwrap<T>(xhr.status, xhr.responseText));
      } catch (e) {
        reject(e);
      }
    };
    xhr.onerror = () => reject(new ApiError("NETWORK", "Cannot reach the server. Check your connection and retry."));
    xhr.onabort = () => reject(new ApiError("NETWORK", "The upload was interrupted. Check your connection and retry."));
    xhr.send(form);
  });
}

/**
 * Idempotency key for a request the server can replay (edits, commands). Uses
 * getRandomValues, which — unlike randomUUID — also exists on plain-http LAN addresses.
 */
export function newRequestId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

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
