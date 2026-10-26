import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEV_ACTOR, getActor } from "./auth";
import { errorResponse, handle } from "./http";
import { ServiceError } from "./service";

afterEach(() => vi.unstubAllEnvs());

const req = (headers: Record<string, string> = {}) => new Request("http://localhost/api/x", { headers });

describe("response envelope (frontend contract)", () => {
  it("wraps success as { ok: true, data }", async () => {
    const res = await handle(async () => ({ status: "clarification_required", candidates: [] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { status: "clarification_required", candidates: [] } });
  });

  it("returns machine-readable errors with field errors and details separated", async () => {
    const res = errorResponse(new ServiceError("VALIDATION_FAILED", "Not permitted.", { fieldErrors: { field: "bad" }, reason: "x" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ ok: false, error: { code: "VALIDATION_FAILED", message: "Not permitted.", details: { reason: "x" }, fieldErrors: { field: "bad" } } });
  });

  it("maps zod and JSON errors to BAD_REQUEST and hides unexpected internals", async () => {
    const zodErr = z.object({ a: z.number() }).safeParse({ a: "x" }).error!;
    expect((await errorResponse(zodErr).json()).error.code).toBe("BAD_REQUEST");
    expect((await errorResponse(new SyntaxError("Unexpected token")).json()).error.code).toBe("BAD_REQUEST");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = errorResponse(new Error("db password=hunter2 at /etc/secret"));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toMatch(/hunter2|secret/);
    log.mockRestore();
  });
});

describe("request parsing", () => {
  it("maps a malformed multipart body to BAD_REQUEST instead of a server error", async () => {
    const { readForm } = await import("./http");
    const bad = new Request("http://x/api", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=zz" }, body: "garbage" });
    const res = await handle(() => readForm(bad));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("BAD_REQUEST");
  });
});

describe("authentication guard", () => {
  it("uses the dev identity in development and accepts dev impersonation headers", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AUTH_MODE", "");
    expect(await getActor(req())).toEqual(DEV_ACTOR);
    expect(await getActor(req({ "x-dev-user-id": "u2", "x-dev-org-id": "org-b" }))).toEqual({ userId: "u2", orgId: "org-b" });
  });

  it("fails closed in production when no auth provider is configured", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_MODE", "");
    await expect(getActor(req())).rejects.toThrow(ServiceError);
    await expect(getActor(req({ "x-dev-org-id": "org-a" }))).rejects.toThrow(/Sign-in is required/);
  });

  it("rejects malformed identity headers", async () => {
    vi.stubEnv("AUTH_MODE", "dev");
    await expect(getActor(req({ "x-dev-org-id": "org-a'; DROP TABLE" }))).rejects.toThrow(/Invalid/);
  });
});

describe("misconfigured server", () => {
  it("answers 503 NOT_CONFIGURED without revealing which settings are missing", async () => {
    const { ConfigurationError } = await import("./container");
    const res = await handle(async () => {
      throw new ConfigurationError("PERSISTENCE=supabase needs DATABASE_URL on the server.");
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe("NOT_CONFIGURED");
    expect(JSON.stringify(body)).not.toContain("DATABASE_URL");
  });
});


describe("refused database login (wrong password or unknown pooler user)", () => {
  afterEach(() => vi.restoreAllMocks());
  it("answers 503 NOT_CONFIGURED and logs where the connection points, never the password", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    vi.stubEnv("DATABASE_URL", "postgresql://postgres.ref:s3cretPassw0rd@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres");
    for (const error of [Object.assign(new Error('password authentication failed for user "postgres"'), { code: "28P01" }), new Error("Tenant or user not found")]) {
      const res = errorResponse(error);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_CONFIGURED");
    }
    expect(logged.join("\n")).toMatch(/database login refused: 28P01 — host "aws-0-ap-northeast-1\.pooler\.supabase\.com" port 6543/);
    expect(logged.join("\n")).not.toContain("s3cretPassw0rd");
    vi.unstubAllEnvs();
  });
});
