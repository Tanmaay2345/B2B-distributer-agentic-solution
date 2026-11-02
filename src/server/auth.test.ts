import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getActor, type AuthContext } from "./auth";
import { supabaseConfig } from "./container";
import { SupabaseIdentity } from "./supabase-auth";

/**
 * Server-side authentication (D-042). A local stand-in for a Supabase project's Auth
 * endpoints publishes a signing key (JWKS) and answers /auth/v1/user, so the real
 * supabase-js verification runs: valid, forged, expired and anonymous tokens. No network.
 */

const b64url = (v: Buffer | string) => Buffer.from(v).toString("base64url");

let server: Server;
let base: string;
let key: KeyObject;
let userCalls = 0;
const kid = "test-key-1";

function token(payload: Record<string, unknown>, signer: KeyObject = key, alg = "ES256") {
  const header = b64url(JSON.stringify({ alg, kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key: signer, dsaEncoding: "ieee-p1363" });
  return `${header}.${body}.${b64url(signature)}`;
}
const now = () => Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({ sub: randomUUID(), role: "authenticated", aud: "authenticated", iat: now(), exp: now() + 3600, ...over });
const req = (headers: Record<string, string> = {}) => new Request("http://app.test/api/batches", { headers });

beforeAll(async () => {
  ({ privateKey: key } = generateKeyPairSync("ec", { namedCurve: "P-256" }));
  const { publicKey } = { publicKey: (await import("node:crypto")).createPublicKey(key) };
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" };
  server = createServer((r, res) => {
    if (r.url === "/auth/v1/.well-known/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
    } else if (r.url === "/auth/v1/user") {
      userCalls++;
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ code: 401, msg: "invalid JWT" }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
afterEach(() => vi.unstubAllEnvs());

describe("Supabase session verification", () => {
  it("accepts a correctly signed, unexpired user token and returns its user id", async () => {
    const c = claims();
    expect(await new SupabaseIdentity(base, "sb_publishable_test").verifiedUserId(req({ authorization: `Bearer ${token(c)}` }))).toBe(c.sub);
  });

  it("rejects forged, expired, anonymous and malformed tokens", async () => {
    const identity = new SupabaseIdentity(base, "sb_publishable_test");
    const { privateKey: attacker } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    for (const bad of [
      token(claims(), attacker), // signed with someone else's key
      token(claims({ exp: now() - 60 })), // expired
      token(claims({ role: "anon", sub: undefined })), // the publishable key's anonymous role
      "not.a.jwt",
    ]) {
      expect(await identity.verifiedUserId(req({ authorization: `Bearer ${bad}` }))).toBeNull();
    }
    expect(await identity.verifiedUserId(req())).toBeNull(); // no token, no cookie
  });

  it("asks the Auth server about legacy shared-secret (HS256) tokens instead of trusting them", async () => {
    const before = userCalls;
    const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const forged = `${header}.${b64url(JSON.stringify(claims()))}.${b64url("x")}`;
    expect(await new SupabaseIdentity(base, "sb_publishable_test").verifiedUserId(req({ authorization: `Bearer ${forged}` }))).toBeNull();
    expect(userCalls).toBe(before + 1);
  });

  it("treats an unreachable Auth server (no cached signing key) as signed out", async () => {
    const c = claims();
    expect(await new SupabaseIdentity("http://localhost:9", "sb_publishable_test").verifiedUserId(req({ authorization: `Bearer ${token(c)}` }))).toBeNull();
  });
});

describe("who is calling (AUTH_MODE)", () => {
  const ctx = (userId: string | null, orgId: string | null): (() => AuthContext) => () => ({
    identity: { verifiedUserId: async () => userId },
    memberships: { orgForUser: async () => orgId },
  });
  const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);

  it("supabase: the organisation comes from the membership, never from request headers", async () => {
    vi.stubEnv("AUTH_MODE", "supabase");
    const actor = await getActor(req({ "x-dev-user-id": "intruder", "x-dev-org-id": "other-org" }), ctx("u-1", "org-1"));
    expect(actor).toEqual({ userId: "u-1", orgId: "org-1" });
  });

  it("supabase: no session → UNAUTHENTICATED; a user without a distributor account → FORBIDDEN; not configured → UNAUTHENTICATED", async () => {
    vi.stubEnv("AUTH_MODE", "supabase");
    expect(await code(getActor(req(), ctx(null, "org-1")))).toBe("UNAUTHENTICATED");
    expect(await code(getActor(req(), ctx("u-1", null)))).toBe("FORBIDDEN");
    expect(await code(getActor(req()))).toBe("UNAUTHENTICATED");
  });

  it("dev mode keeps working as before, and any other mode fails closed", async () => {
    vi.stubEnv("AUTH_MODE", "dev");
    expect(await getActor(req())).toEqual({ userId: "dev-user", orgId: "dev-org" });
    vi.stubEnv("AUTH_MODE", "something");
    expect(await code(getActor(req()))).toBe("UNAUTHENTICATED");
  });
});

describe("Supabase configuration", () => {
  const full: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    PERSISTENCE: "supabase",
    AUTH_MODE: "supabase",
    DATABASE_URL: "postgres://user:secret@db.example.supabase.co:5432/postgres",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SECRET_KEY: "sb_secret_xxx",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_xxx",
  };

  it("accepts a complete server configuration", () => {
    expect(supabaseConfig(full)).toMatchObject({ url: "https://example.supabase.co", databaseUrl: full.DATABASE_URL });
  });

  it("names what is missing without ever printing a value", () => {
    let message = "";
    try {
      supabaseConfig({ ...full, DATABASE_URL: "", SUPABASE_SECRET_KEY: "" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("SUPABASE_SECRET_KEY");
    expect(message).not.toContain("sb_publishable_xxx");
  });

  it("names a value still holding a .env.local placeholder (never the value)", () => {
    expect(() => supabaseConfig({ ...full, SUPABASE_SECRET_KEY: "PASTE_SECRET_KEY_HERE" })).toThrow(/placeholder value of SUPABASE_SECRET_KEY/);
  });

  it("refuses a publishable key in the secret slot and Supabase storage without Supabase sign-in", () => {
    expect(() => supabaseConfig({ ...full, SUPABASE_SECRET_KEY: "sb_publishable_xxx" })).toThrow(/publishable/);
    expect(() => supabaseConfig({ ...full, AUTH_MODE: "dev" })).toThrow(/AUTH_MODE=supabase/);
  });

  // Preview 2026-11-02: a DATABASE_URL without "@host" made every API call fail with a bare "Invalid URL" (500).
  it("refuses a malformed DATABASE_URL as a setup problem, naming the mistake but never the password", () => {
    const broken = "postgresql://postgres:s3cretPassw0rd-.supabase.co:5432/postgres";
    let error: Error | null = null;
    try {
      supabaseConfig({ ...full, DATABASE_URL: broken });
    } catch (e) {
      error = e as Error;
    }
    expect(error?.name).toBe("ConfigurationError");
    expect(error?.message).toMatch(/no @ between the password and the host/);
    expect(error?.message).not.toContain("s3cretPassw0rd");
  });
});
