"use client";

import type { FileFacts, PdfFacts } from "@/domain/file-match";
import type { DirHandle, FileEntryHandle, SharedFolder } from "./folder-access";

/**
 * D-153: lists the files of the shared folders, in the browser, within fixed limits. It reads names, sizes and
 * modification dates (browsers expose no creation date); a PDF's own metadata and text are read only for the few
 * files the matcher asks about (`readPdfFacts`), locally, with pdf.js. Nothing leaves the browser.
 */
export const INDEX_LIMITS = { maxDepth: 3, maxEntries: 5000, budgetMs: 3000 } as const;

export interface IndexResult {
  files: FileFacts[];
  /** The handle behind each file, by `FileFacts.id` (to read it once it is chosen). */
  handles: Map<string, FileEntryHandle>;
  visited: number;
  folders: number;
  truncated: boolean;
}

const hidden = (name: string) => name.startsWith(".") || name.startsWith("~$") || /^(?:node_modules|\$recycle\.bin|system volume information)$/i.test(name);

export async function indexFolders(folders: SharedFolder[], opts: { now?: () => number; limits?: Partial<{ maxDepth: number; maxEntries: number; budgetMs: number }> } = {}): Promise<IndexResult> {
  const limits = { ...INDEX_LIMITS, ...opts.limits };
  const now = opts.now ?? (() => Date.now());
  const until = now() + limits.budgetMs;
  const files: FileFacts[] = [];
  const handles = new Map<string, FileEntryHandle>();
  let visited = 0;
  let truncated = false;
  const walk = async (dir: DirHandle, folder: SharedFolder, path: string[], depth: number): Promise<void> => {
    for await (const entry of dir.values()) {
      if (visited >= limits.maxEntries || now() > until) {
        truncated = true;
        return;
      }
      visited++;
      if (hidden(entry.name)) continue;
      if (entry.kind === "directory") {
        if (depth < limits.maxDepth) await walk(entry, folder, [...path, entry.name], depth + 1);
        continue;
      }
      let file: File;
      try {
        file = await entry.getFile();
      } catch {
        continue; // unreadable (moved, locked): skipped
      }
      const id = `${folder.id}/${[...path, entry.name].join("/")}`;
      handles.set(id, entry);
      files.push({ id, name: entry.name, folder: folder.name, path: [...path, entry.name].join("/"), size: file.size, type: file.type, lastModified: file.lastModified });
    }
  };
  for (const f of folders) {
    if (truncated) break;
    await walk(f.handle, f, [], 0);
  }
  return { files, handles, visited, folders: folders.length, truncated };
}

/** PDF date strings ("D:20261127093000+05'30'") as ISO, or null. */
export function pdfDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = value.match(/^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(\d{2})?'?(\d{2})?'?/);
  if (!m) return null;
  const [, y, mo = "01", d = "01", h = "00", mi = "00", s = "00", sign, th, tm] = m;
  const tz = !sign || sign.toUpperCase() === "Z" ? "Z" : `${sign}${th ?? "00"}:${tm ?? "00"}`;
  const t = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${tz}`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Pages and characters read from a PDF's text layer: enough for the heading and dates, not the whole document. */
export const PDF_TEXT_LIMITS = { pages: 2, chars: 4000 } as const;

/**
 * Reads a PDF's metadata and the text layer of its first pages, locally, with pdf.js (loaded only when needed). No
 * OCR: a scanned PDF has no text layer and simply gives none (it can still be read after the person confirms it).
 */
export async function readPdfFacts(file: Blob): Promise<PdfFacts | null> {
  try {
    const pdfjs = await import("pdfjs-dist");
    if (!pdfjs.GlobalWorkerOptions.workerSrc) pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
    // Text only: no fonts, no scripts, no forms are run (enableXfa off); nothing is fetched or sent.
    const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), disableFontFace: true, enableXfa: false });
    const doc = await task.promise;
    try {
      const meta = (await doc.getMetadata().catch(() => null))?.info as Record<string, unknown> | undefined;
      let text = "";
      for (let p = 1; p <= Math.min(doc.numPages, PDF_TEXT_LIMITS.pages) && text.length < PDF_TEXT_LIMITS.chars; p++) {
        const content = await (await doc.getPage(p)).getTextContent();
        text += ` ${content.items.map((i) => ("str" in i ? i.str : "")).join(" ")}`;
      }
      const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);
      return { title: str(meta?.Title), subject: str(meta?.Subject), keywords: str(meta?.Keywords), created: pdfDate(meta?.CreationDate), modified: pdfDate(meta?.ModDate), text: text.trim().slice(0, PDF_TEXT_LIMITS.chars) };
    } finally {
      await task.destroy();
    }
  } catch {
    return null; // not a readable PDF here: matched on its name and dates only
  }
}
