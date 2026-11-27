"use client";

/**
 * D-153: the folders a person has shared with this app for finding documents on their computer. Browser only: the
 * server never sees a folder, a file name or a file list.
 *
 * - Uses the File System Access API (`showDirectoryPicker`) where the browser has it (Chromium desktop and recent
 *   Chromium on Android, per MDN). Firefox and Safari do not: `capability()` says so, and the caller falls back to the
 *   ordinary single-file picker (D-152). Folder discovery is never claimed there.
 * - A folder is shared only by the person's click (the picker needs user activation), read-only (`mode: "read"`), one
 *   folder at a time. Downloads and Documents are offered as starting points (`startIn`); the person confirms the folder.
 * - Shared folders are remembered per account (organisation + user) in this browser's IndexedDB, where the browser
 *   allows a handle to be kept. Whether access still applies is asked each time (`queryPermission`); renewing it needs a
 *   click (`requestPermission`). "Stop sharing" forgets the folder here (`revoke`); the browser's site settings can
 *   also withdraw it.
 */

/** The parts of the File System Access API this module uses (structurally typed, so tests can supply fakes). */
export interface DirHandle {
  kind: "directory";
  name: string;
  values(): AsyncIterable<DirHandle | FileEntryHandle>;
  queryPermission?(d: { mode: "read" }): Promise<PermissionState>;
  requestPermission?(d: { mode: "read" }): Promise<PermissionState>;
  isSameEntry?(other: DirHandle): Promise<boolean>;
}
export interface FileEntryHandle {
  kind: "file";
  name: string;
  getFile(): Promise<File>;
}
export type StartIn = "downloads" | "documents";

export interface SharedFolder {
  /** Local id of this shared folder (not a path; browsers do not reveal paths). */
  id: string;
  name: string;
  startIn: StartIn | "other";
  sharedAt: string;
  handle: DirHandle;
}

/** Where shared folders are kept: IndexedDB in the browser, a Map in tests. */
export interface FolderStore {
  list(account: string): Promise<SharedFolder[]>;
  put(account: string, folder: SharedFolder): Promise<void>;
  remove(account: string, id: string): Promise<void>;
}

export interface FolderEnv {
  showDirectoryPicker?: (o: { id?: string; mode: "read"; startIn?: StartIn }) => Promise<DirHandle>;
  store: FolderStore;
  now?: () => Date;
  newId?: () => string;
}

export type Capability = { folders: true } | { folders: false; reason: "unsupported_browser" | "insecure_context" };

export function capability(env: Pick<FolderEnv, "showDirectoryPicker">, secure = typeof window === "undefined" ? true : window.isSecureContext): Capability {
  if (!secure) return { folders: false, reason: "insecure_context" };
  return typeof env.showDirectoryPicker === "function" ? { folders: true } : { folders: false, reason: "unsupported_browser" };
}

/** The account a set of shared folders belongs to: another sign-in in the same browser never sees them. */
export const accountKey = (orgId: string, userId: string) => `${orgId}:${userId}`;

export type GrantResult = { ok: true; folder: SharedFolder } | { ok: false; reason: "cancelled" | "refused" | "unsupported" | "already_shared" };

/**
 * Shares one folder. MUST be called from the person's click (the browser refuses otherwise). A browser refusal (a system
 * or otherwise protected folder) is reported as "refused": the person can choose a folder inside it instead.
 */
export async function shareFolder(env: FolderEnv, account: string, startIn: StartIn | "other"): Promise<GrantResult> {
  if (!env.showDirectoryPicker) return { ok: false, reason: "unsupported" };
  let handle: DirHandle;
  try {
    handle = await env.showDirectoryPicker({ id: `kirana-${startIn}`, mode: "read", ...(startIn === "other" ? {} : { startIn }) });
  } catch (e) {
    const name = (e as { name?: string })?.name;
    return { ok: false, reason: name === "AbortError" ? "cancelled" : "refused" };
  }
  for (const f of await env.store.list(account)) {
    if (f.handle.isSameEntry && (await f.handle.isSameEntry(handle).catch(() => false))) return { ok: false, reason: "already_shared" };
  }
  const folder: SharedFolder = { id: env.newId?.() ?? crypto.randomUUID(), name: handle.name, startIn, sharedAt: (env.now?.() ?? new Date()).toISOString(), handle };
  await env.store.put(account, folder);
  return { ok: true, folder };
}

export type FolderState = { folder: SharedFolder; access: "granted" | "prompt" | "denied" };

/** The shared folders and whether access still applies, without asking anything (no prompt, no click needed). */
export async function sharedFolders(env: FolderEnv, account: string): Promise<FolderState[]> {
  const folders = await env.store.list(account);
  return Promise.all(
    folders.map(async (folder) => {
      const access = folder.handle.queryPermission ? await folder.handle.queryPermission({ mode: "read" }).catch(() => "prompt" as const) : "granted";
      return { folder, access: access as FolderState["access"] };
    }),
  );
}

/** Renews access to folders whose permission lapsed. MUST be called from the person's click. */
export async function renewAccess(states: FolderState[]): Promise<FolderState[]> {
  const out: FolderState[] = [];
  for (const s of states) {
    if (s.access !== "prompt" || !s.folder.handle.requestPermission) {
      out.push(s);
      continue;
    }
    const access = await s.folder.handle.requestPermission({ mode: "read" }).catch(() => "denied" as const);
    out.push({ folder: s.folder, access: access as FolderState["access"] });
  }
  return out;
}

/** "Stop sharing": the folder is forgotten for this account; it is never searched again unless shared again. */
export async function revokeFolder(env: FolderEnv, account: string, id: string): Promise<void> {
  await env.store.remove(account, id);
}

/** IndexedDB-backed store (the browser keeps the directory handles; nothing else is stored). */
export function indexedDbFolderStore(dbName = "kirana-shared-folders"): FolderStore {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("folders", { keyPath: "key" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const run = async <T,>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const req = fn(db.transaction("folders", mode).objectStore("folders"));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    list: async (account) => {
      const all = (await run<{ key: string; account: string; folder: SharedFolder }[]>("readonly", (s) => s.getAll())) ?? [];
      return all.filter((r) => r.account === account).map((r) => r.folder);
    },
    put: async (account, folder) => void (await run("readwrite", (s) => s.put({ key: `${account}|${folder.id}`, account, folder }))),
    remove: async (account, id) => void (await run("readwrite", (s) => s.delete(`${account}|${id}`))),
  };
}

/** The browser's real environment. */
export function browserFolderEnv(): FolderEnv {
  const w = typeof window === "undefined" ? undefined : (window as unknown as { showDirectoryPicker?: FolderEnv["showDirectoryPicker"] });
  return { showDirectoryPicker: w?.showDirectoryPicker?.bind(window), store: indexedDbFolderStore() };
}

/** A Map-backed store (tests, and a browser where IndexedDB is unavailable: nothing is remembered then). */
export function memoryFolderStore(): FolderStore {
  const m = new Map<string, SharedFolder[]>();
  return {
    list: async (a) => [...(m.get(a) ?? [])],
    put: async (a, f) => void m.set(a, [...(m.get(a) ?? []).filter((x) => x.id !== f.id), f]),
    remove: async (a, id) => void m.set(a, (m.get(a) ?? []).filter((x) => x.id !== id)),
  };
}
