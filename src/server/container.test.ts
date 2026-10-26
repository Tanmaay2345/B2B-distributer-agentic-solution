import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtractor, getService, resolveDataDir } from "./container";
import { ExtractionError } from "./ports";

afterEach(() => vi.unstubAllEnvs());

describe("extraction provider selection", () => {
  it("defaults to the disabled provider when nothing is configured", async () => {
    vi.stubEnv("EXTRACTION_PROVIDER", "");
    const extractor = createExtractor();
    expect(extractor.provider).toBe("disabled");
    await expect(extractor.extract({ bytes: new Uint8Array([1]), mimeType: "image/png" })).rejects.toBeInstanceOf(ExtractionError);
  });

  it("only uses the paid provider on explicit opt-in", () => {
    expect(createExtractor("claude").provider).toBe("anthropic");
    expect(createExtractor("fixture").demo).toBe(true);
    expect(() => createExtractor("openai")).toThrow(/Unknown EXTRACTION_PROVIDER/);
  });
});

describe("data directory resolution (P-038)", () => {
  const cwd = path.resolve("/srv/kirana-app");

  it("uses an absolute DATA_DIR as given, outside the project", () => {
    expect(resolveDataDir("/var/lib/kirana", cwd)).toBe(path.resolve("/var/lib/kirana"));
    expect(resolveDataDir("/var/lib/kirana/../kirana-data/", cwd)).toBe(path.resolve("/var/lib/kirana-data"));
  });

  it("resolves a relative DATA_DIR against the working directory", () => {
    expect(resolveDataDir(".data", cwd)).toBe(path.join(cwd, ".data"));
    expect(resolveDataDir("data/local", cwd)).toBe(path.join(cwd, "data", "local"));
    expect(resolveDataDir("../kirana-data", cwd)).toBe(path.resolve("/srv/kirana-data"));
  });

  it("defaults to .data when DATA_DIR is unset or blank (never the project folder itself)", () => {
    expect(resolveDataDir(undefined, cwd)).toBe(path.join(cwd, ".data"));
    expect(resolveDataDir("", cwd)).toBe(path.join(cwd, ".data"));
    expect(resolveDataDir("   ", cwd)).toBe(path.join(cwd, ".data"));
  });

  it("refuses the project folder, the filesystem root and invalid characters", () => {
    expect(() => resolveDataDir(".", cwd)).toThrow(/project folder/);
    expect(() => resolveDataDir(cwd, cwd)).toThrow(/project folder/);
    expect(() => resolveDataDir("/", cwd)).toThrow(/filesystem root/);
    expect(() => resolveDataDir("data\0x", cwd)).toThrow(/invalid character/);
  });

  it("does not trim a path: a project folder whose name ends in a space is still refused", () => {
    const spaced = path.resolve("/srv/Kirana Store AI ");
    expect(() => resolveDataDir(spaced, spaced)).toThrow(/project folder/);
    expect(resolveDataDir("data ", spaced)).toBe(path.join(spaced, "data "));
  });

  describe("the running service with an absolute DATA_DIR", () => {
    const g = globalThis as unknown as { batchService?: unknown };
    let external: string;
    afterEach(async () => {
      delete g.batchService;
      await rm(external, { recursive: true, force: true });
    });

    it("refuses to start with an invalid DATA_DIR and creates nothing", async () => {
      external = await mkdtemp(path.join(tmpdir(), "kirana-data-"));
      const before = await readdir(process.cwd());
      // (A NUL byte cannot occur in a real environment variable; resolveDataDir's own test covers it.)
      for (const bad of [".", "/", process.cwd()]) {
        vi.stubEnv("DATA_DIR", bad);
        delete g.batchService;
        expect(() => getService()).toThrow(/DATA_DIR/);
        expect(g.batchService).toBeUndefined();
      }
      expect(await readdir(process.cwd())).toEqual(before);
    });

    it("writes documents and records only inside that directory", async () => {
      external = await mkdtemp(path.join(tmpdir(), "kirana-data-"));
      vi.stubEnv("DATA_DIR", external);
      vi.stubEnv("EXTRACTION_PROVIDER", "disabled");
      delete g.batchService;
      const svc = getService().forActor({ userId: "u", orgId: "o" });
      await svc.upload({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]), originalName: "x.png" });
      expect(existsSync(path.join(external, "db.json"))).toBe(true);
      expect(await readdir(path.join(external, "documents"))).toHaveLength(1);
      // The old path.join behaviour would have created <project>/<external> instead.
      expect(existsSync(path.join(process.cwd(), external))).toBe(false);
    });
  });
});
