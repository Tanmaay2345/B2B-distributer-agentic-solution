import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** scripts/voice-codemix-eval.ts guards, offline (a fake key; the real one is never loaded). */
const ROOT = path.resolve(__dirname, "../..");
// Never the real recordings: an empty folder, so a real run is impossible whatever eval/private holds.
const EMPTY = mkdtempSync(path.join(tmpdir(), "codemix-empty-"));
const run = (args: string[]): Promise<{ code: number; out: string }> =>
  new Promise((resolve) =>
    execFile(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/voice-codemix-eval.ts", "--clips", EMPTY, ...args], { cwd: ROOT, env: { ...process.env, GNANI_API_KEY: "fake-codemix-key" }, timeout: 120_000 }, (e, out, err) =>
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err }),
    ),
  );

describe("voice-codemix guards (nothing is sent)", () => {
  it("refuses real calls without --allow-paid, above the cap, below the plan, with an undocumented language, or without checked recordings", async () => {
    expect((await run(["--max-calls", "12"])).out).toMatch(/Refusing to call Gnani/);
    expect((await run(["--dry-run", "--max-calls", "13"])).out).toMatch(/from 1 to 12/);
    expect((await run(["--dry-run", "--max-calls", "11"])).out).toMatch(/needs 12 calls but --max-calls is 11\. Nothing was sent/);
    expect((await run(["--dry-run", "--languages", "en-IN,xx-IN", "--max-calls", "12"])).out).toMatch(/Unsupported language code\(s\): xx-IN/);
    const noClips = await run(["--allow-paid", "--max-calls", "12", "--case", "c01"]);
    expect([noClips.code, /Run --check first\. Nothing was sent/.test(noClips.out)]).toEqual([2, true]);
  }, 120_000);

  it("a dry run is labelled as not live, covers 3 language codes per case, and a correct c01 transcript becomes the correct proposal (D-050)", async () => {
    const r = await run(["--dry-run", "--case", "c01", "--max-calls", "3"]);
    expect(r.out).toMatch(/DRY RUN \(fake Gnani returns the reference text; NOT a live result\): 3 call\(s\)/);
    expect(r.out.match(/^c01 (en-IN|hi-IN|pa-IN) /gm)).toHaveLength(3);
    expect(r.out.match(/correct proposal 1\/1 · false actions 0/g)).toHaveLength(3); // before D-050: 0/1 (the interpreter refused code-mixed text)
    expect(r.out).not.toContain("fake-codemix-key");
  }, 120_000);
});
