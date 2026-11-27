import { describe, expect, it, vi } from "vitest";
import { accountKey, capability, memoryFolderStore, revokeFolder, shareFolder, sharedFolders, type DirHandle, type FileEntryHandle, type SharedFolder } from "./folder-access";
import { indexFolders, pdfDate } from "./local-index";

/** D-153: folder access and the local index, with fake handles (no real disk). */
const fileH = (name: string): FileEntryHandle => ({ kind: "file", name, getFile: async () => new File([new Uint8Array(10)], name, { lastModified: 1 }) });
const dirH = (name: string, entries: (DirHandle | FileEntryHandle)[]): DirHandle => ({
  kind: "directory",
  name,
  values: async function* () {
    yield* entries;
  },
});
const shared = (handle: DirHandle): SharedFolder => ({ id: "f1", name: handle.name, startIn: "downloads", sharedAt: "", handle });

describe("folder access (D-153)", () => {
  it("capability: only where the browser has the folder picker, and only in a secure context", () => {
    expect(capability({ showDirectoryPicker: async () => dirH("x", []) }, true)).toEqual({ folders: true });
    expect(capability({}, true)).toEqual({ folders: false, reason: "unsupported_browser" });
    expect(capability({ showDirectoryPicker: async () => dirH("x", []) }, false)).toEqual({ folders: false, reason: "insecure_context" });
  });

  it("share: read-only from the asked starting folder; a cancel or a refusal stores nothing; the same folder is not added twice", async () => {
    const store = memoryFolderStore();
    const a = accountKey("org-a", "anita");
    const picker = vi.fn(async () => ({ ...dirH("Documents", []), isSameEntry: async (o: DirHandle) => o.name === "Documents" }));
    expect(await shareFolder({ showDirectoryPicker: picker, store, newId: () => "f1" }, a, "documents")).toMatchObject({ ok: true, folder: { name: "Documents", startIn: "documents" } });
    expect(picker).toHaveBeenCalledWith({ id: "kirana-documents", mode: "read", startIn: "documents" });
    expect(await shareFolder({ showDirectoryPicker: picker, store }, a, "documents")).toEqual({ ok: false, reason: "already_shared" });
    const cancel = vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { name: "AbortError" })));
    expect(await shareFolder({ showDirectoryPicker: cancel, store }, a, "downloads")).toEqual({ ok: false, reason: "cancelled" });
    expect(await shareFolder({ store }, a, "downloads")).toEqual({ ok: false, reason: "unsupported" });
    expect((await sharedFolders({ store }, a)).map((s) => s.folder.name)).toEqual(["Documents"]);
    expect(await sharedFolders({ store }, accountKey("org-a", "ravi"))).toEqual([]); // per account
    await revokeFolder({ store }, a, "f1");
    expect(await sharedFolders({ store }, a)).toEqual([]);
  });
});

describe("the local index (D-153)", () => {
  it("lists files inside the shared folders only, skipping hidden ones, to a depth of 3", async () => {
    const deep = dirH("l1", [fileH("a.pdf"), dirH("l2", [fileH("b.pdf"), dirH("l3", [fileH("c.pdf"), dirH("l4", [fileH("too-deep.pdf")])])])]);
    const root = dirH("Downloads", [fileH("top.pdf"), fileH(".hidden.pdf"), dirH(".git", [fileH("x.pdf")]), deep]);
    const r = await indexFolders([shared(root)]);
    expect(r.files.map((f) => f.path).sort()).toEqual(["l1/a.pdf", "l1/l2/b.pdf", "l1/l2/l3/c.pdf", "top.pdf"]);
    expect(r.files[0]).toMatchObject({ folder: "Downloads" });
    expect(r.handles.size).toBe(4);
  });

  it("stops at the entry limit and the time budget, and says so", async () => {
    const many = dirH("Downloads", Array.from({ length: 50 }, (_, i) => fileH(`f${i}.pdf`)));
    expect(await indexFolders([shared(many)], { limits: { maxEntries: 10 } })).toMatchObject({ visited: 10, truncated: true });
    let t = 0;
    expect((await indexFolders([shared(many)], { now: () => (t += 1000), limits: { budgetMs: 2500 } })).truncated).toBe(true);
  });

  it("PDF dates: the PDF's own date format", () => {
    expect(pdfDate("D:20261127093000+05'30'")).toBe("2026-11-27T04:00:00.000Z");
    expect(pdfDate("D:20261127")).toBe("2026-11-27T00:00:00.000Z");
    expect(pdfDate("not a date")).toBeNull();
    expect(pdfDate(undefined)).toBeNull();
  });
});
