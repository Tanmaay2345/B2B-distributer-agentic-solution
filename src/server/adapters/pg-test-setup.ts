/**
 * Vitest global setup for the PostgreSQL tests (TEST ONLY).
 *
 * Uses TEST_DATABASE_URL when given (any PostgreSQL 15+ you can create databases on).
 * Otherwise, if PostgreSQL server binaries are installed locally, starts a throwaway
 * cluster in a temporary folder on a free port and stops it afterwards. Either way it
 * builds a template database with the Supabase shim + our migrations; each test file
 * clones it (`createTestDatabase`). Without either, the PostgreSQL tests are skipped.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import type { TestProject } from "vitest/node";

const ROOT = path.resolve(import.meta.dirname, "../../..");
export const TEMPLATE_DB = "kirana_template";
const BIN_DIRS = [
  "/usr/lib/postgresql/17/bin",
  "/usr/lib/postgresql/16/bin",
  "/usr/lib/postgresql/15/bin",
  // macOS Homebrew (Apple silicon, then Intel)
  "/opt/homebrew/opt/postgresql@16/bin",
  "/usr/local/opt/postgresql@16/bin",
];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/** Runs a PostgreSQL binary; as root, via the `postgres` system user (initdb refuses root). */
function pgCmd(bin: string, args: string[]) {
  const isRoot = process.getuid?.() === 0;
  return isRoot ? { cmd: "runuser", args: ["-u", "postgres", "--", bin, ...args] } : { cmd: bin, args };
}

export async function applySchema(url: string) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(readFileSync(path.join(ROOT, "supabase/tests/supabase-shim.sql"), "utf8"));
    const dir = path.join(ROOT, "supabase/migrations");
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await sql.unsafe(readFileSync(path.join(dir, f), "utf8"));
    }
  } finally {
    await sql.end();
  }
}

export default async function setup(project: TestProject) {
  let adminUrl = process.env.TEST_DATABASE_URL ?? "";
  let stop: (() => Promise<void>) | null = null;

  if (!adminUrl) {
    const bin = BIN_DIRS.find((d) => existsSync(path.join(d, "initdb")));
    if (!bin) {
      project.provide("pgAdminUrl", "");
      return;
    }
    const dir = mkdtempSync(path.join(tmpdir(), "kirana-pg-"));
    chmodSync(dir, 0o777);
    const data = path.join(dir, "data");
    const port = await freePort();
    if (process.getuid?.() === 0) execFileSync("chown", ["postgres", dir]);
    const init = pgCmd(path.join(bin, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"]);
    execFileSync(init.cmd, init.args, { stdio: "ignore" });
    const run = pgCmd(path.join(bin, "postgres"), ["-D", data, "-p", String(port), "-k", dir, "-c", "listen_addresses=127.0.0.1", "-c", "fsync=off"]);
    // macOS: the server refuses to start without a locale in its environment ("postmaster became multithreaded").
    const server = spawn(run.cmd, run.args, { stdio: "ignore", env: { ...process.env, LC_ALL: "C" } });
    adminUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
    for (let i = 0; ; i++) {
      try {
        const probe = postgres(adminUrl, { max: 1, connect_timeout: 2, onnotice: () => {} });
        await probe`select 1`;
        await probe.end();
        break;
      } catch (e) {
        if (i > 50) {
          // Never started: leave no server or temporary cluster behind.
          server.kill("SIGKILL");
          rmSync(dir, { recursive: true, force: true });
          throw e;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    stop = async () => {
      const ctl = pgCmd(path.join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"]);
      try {
        execFileSync(ctl.cmd, ctl.args, { stdio: "ignore", timeout: 15000 });
      } catch {
        server.kill("SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    };
  }

  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${TEMPLATE_DB} with (force)`);
  await admin.unsafe(`create database ${TEMPLATE_DB}`);
  await admin.end();
  await applySchema(adminUrl.replace(/\/[^/]*$/, `/${TEMPLATE_DB}`));
  project.provide("pgAdminUrl", adminUrl);

  return async () => {
    if (stop) await stop();
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    pgAdminUrl: string;
  }
}
