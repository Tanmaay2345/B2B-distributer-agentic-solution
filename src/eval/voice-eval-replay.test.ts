import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** scripts/voice-eval.ts replays (offline): only transcripts Gnani really returned are scored. */
const ROOT = path.resolve(__dirname, "../..");
const run = (args: string[]): Promise<string> =>
  new Promise((resolve) => execFile(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/voice-eval.ts", ...args], { cwd: ROOT, env: { ...process.env, GNANI_API_KEY: "" }, timeout: 60_000 }, (_e, out, err) => resolve(out + err)));

describe("voice-eval replay", () => {
  it("skips clips without a real transcript instead of scoring them with the reference text", async () => {
    const out = await run(["--dry-run", "--replay-known", "--max-calls", "2", "--case", "v02"]);
    expect(out).toMatch(/v02 baseline skipped: no real transcript to replay/);
    expect(out).toMatch(/Calls: 0/);
  }, 60_000);

  it("--replay-file re-scores a past run per clip and mode", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "replay-"));
    const file = path.join(dir, "past.json");
    await writeFile(file, JSON.stringify({ results: [{ id: "v01", mode: "boosted", transcript: "change colgate quantity to 34 raju general store" }] }));
    try {
      const out = await run(["--dry-run", "--replay-file", file, "--compare-bias", "--max-calls", "2", "--case", "v01"]);
      expect(out).toMatch(/v01 baseline skipped: no real transcript to replay/);
      expect(out).toMatch(/v01 boosted .*qty ✗ product ✓ .*resolved proposal .*"change colgate quantity to 34 raju general store"/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses replays without --dry-run and undocumented settings, before anything is sent", async () => {
    expect(await run(["--allow-paid", "--replay-known", "--case", "v01"])).toMatch(/only work with --dry-run/);
    expect(await run(["--dry-run", "--case", "v01", "--boosted-only", "--bias-score", "3"])).toMatch(/--bias-score must be one of/);
  }, 60_000);
});
