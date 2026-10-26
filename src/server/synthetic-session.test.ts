import { afterEach, describe, expect, it, vi } from "vitest";
import { getActor, type AuthContext } from "./auth";
import { fallbackSessionEmail, isLocalRequest, previewDemoEmail, syntheticSessionEmail } from "./synthetic-session";

/** The local synthetic test session (D-053): only in development, only when switched on, only for synthetic accounts, only on localhost. */
const EMAIL = "kirana-synthetic-b@example.com";
const dev = { NODE_ENV: "development", AUTH_MODE: "supabase", LOCAL_SYNTHETIC_SESSION: EMAIL };

describe("when the local test session is allowed", () => {
  it("development + AUTH_MODE=supabase + a synthetic test address", () => {
    expect(syntheticSessionEmail(dev)).toBe(EMAIL);
  });

  it("never in production builds, on Vercel, without the flag, in another auth mode, or for a non-synthetic address", () => {
    expect(syntheticSessionEmail({ ...dev, NODE_ENV: "production" })).toBeNull();
    expect(syntheticSessionEmail({ ...dev, VERCEL: "1" })).toBeNull();
    expect(syntheticSessionEmail({ ...dev, VERCEL_ENV: "preview" })).toBeNull();
    expect(syntheticSessionEmail({ ...dev, LOCAL_SYNTHETIC_SESSION: "" })).toBeNull();
    expect(syntheticSessionEmail({ ...dev, AUTH_MODE: "dev" })).toBeNull();
    for (const email of ["owner@realdistributor.in", "kirana-synthetic-b@gmail.com", "x-kirana-synthetic-b@example.com", "kirana-synthetic-@example.com"]) {
      expect(syntheticSessionEmail({ ...dev, LOCAL_SYNTHETIC_SESSION: email })).toBeNull();
    }
  });

  it("only for requests addressed to this machine", () => {
    expect(isLocalRequest("http://localhost:3105/api/batches")).toBe(true);
    expect(isLocalRequest("http://127.0.0.1:3105/")).toBe(true);
    expect(isLocalRequest("http://[::1]:3105/")).toBe(true);
    expect(isLocalRequest("http://192.168.1.20:3105/")).toBe(false);
    expect(isLocalRequest("https://app.example.com/")).toBe(false);
    expect(isLocalRequest("not a url")).toBe(false);
  });
});

describe("getActor with the local test session", () => {
  afterEach(() => vi.unstubAllEnvs());
  const on = () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AUTH_MODE", "supabase");
    vi.stubEnv("LOCAL_SYNTHETIC_SESSION", EMAIL);
  };
  const synthetic = { userId: "synthetic-user", orgId: "synthetic-org" };
  const ctx = (sessionUser: string | null, member: typeof synthetic | null = synthetic): (() => AuthContext) => () => ({
    identity: { verifiedUserId: async () => sessionUser },
    memberships: { orgForUser: async () => "real-org", syntheticMember: async (email) => (email === EMAIL ? member : null) },
  });
  const req = (url = "http://localhost:3105/api/batches") => new Request(url);
  const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);

  it("no session → the synthetic member (from the database), never a header-supplied identity", async () => {
    on();
    const r = new Request("http://localhost:3105/api/batches", { headers: { "x-dev-user-id": "intruder", "x-dev-org-id": "other" } });
    expect(await getActor(r, ctx(null))).toEqual(synthetic);
  });

  it("a real signed-in session always wins", async () => {
    on();
    expect(await getActor(req(), ctx("real-user"))).toEqual({ userId: "real-user", orgId: "real-org" });
  });

  it("refused when the address is not a member of a SYNTHETIC TEST organisation", async () => {
    on();
    expect(await code(getActor(req(), ctx(null, null)))).toBe("FORBIDDEN");
  });

  it("not used for a request from another host, in production, or when switched off", async () => {
    on();
    expect(await code(getActor(req("http://192.168.1.20:3105/api/batches"), ctx(null)))).toBe("UNAUTHENTICATED");
    vi.stubEnv("NODE_ENV", "production");
    expect(await code(getActor(req(), ctx(null)))).toBe("UNAUTHENTICATED");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("LOCAL_SYNTHETIC_SESSION", "");
    expect(await code(getActor(req(), ctx(null)))).toBe("UNAUTHENTICATED");
  });
});

describe("Preview demo session (D-058): Vercel Preview only, synthetic accounts only", () => {
  const preview = { NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "preview", AUTH_MODE: "supabase", PREVIEW_DEMO_SESSION: EMAIL };
  const url = "https://b2-b-distributer-agentic-solution-94ajvbigv.vercel.app/api/batches";

  it("allowed on a Vercel Preview with a synthetic address, whatever host the request reports", () => {
    expect(previewDemoEmail(preview)).toBe(EMAIL);
    expect(fallbackSessionEmail(url, preview)).toEqual({ email: EMAIL, kind: "preview" });
    expect(fallbackSessionEmail("http://127.0.0.1:3000/api/batches", preview)).toEqual({ email: EMAIL, kind: "preview" }); // internal address behind Vercel
  });

  it("never in Production, never off Vercel, never without the flag, never for a non-synthetic address", () => {
    expect(previewDemoEmail({ ...preview, VERCEL_ENV: "production" })).toBeNull();
    expect(previewDemoEmail({ ...preview, VERCEL_ENV: undefined, VERCEL: undefined })).toBeNull(); // next start elsewhere
    expect(previewDemoEmail({ ...preview, VERCEL_ENV: "development" })).toBeNull();
    expect(previewDemoEmail({ ...preview, PREVIEW_DEMO_SESSION: "" })).toBeNull();
    expect(previewDemoEmail({ ...preview, AUTH_MODE: "dev" })).toBeNull();
    expect(previewDemoEmail({ ...preview, PREVIEW_DEMO_SESSION: "owner@realdistributor.in" })).toBeNull();
    expect(fallbackSessionEmail("https://orders.example.com/api/batches", { ...preview, VERCEL_ENV: "production" })).toBeNull();
  });

  it("the two switches stay separate: the local one never works on Vercel, the Preview one never locally", () => {
    expect(fallbackSessionEmail(url, { ...preview, PREVIEW_DEMO_SESSION: undefined, LOCAL_SYNTHETIC_SESSION: EMAIL })).toBeNull();
    expect(fallbackSessionEmail("http://localhost:3105/", { NODE_ENV: "development", AUTH_MODE: "supabase", PREVIEW_DEMO_SESSION: EMAIL })).toBeNull();
  });
});

describe("getActor on a Vercel Preview with the demo session", () => {
  afterEach(() => vi.unstubAllEnvs());
  const on = () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("AUTH_MODE", "supabase");
    vi.stubEnv("PREVIEW_DEMO_SESSION", EMAIL);
  };
  const synthetic = { userId: "synthetic-user", orgId: "synthetic-org" };
  const ctx = (sessionUser: string | null, member: typeof synthetic | null = synthetic): (() => AuthContext) => () => ({
    identity: { verifiedUserId: async () => sessionUser },
    memberships: { orgForUser: async () => "real-org", syntheticMember: async (email) => (email === EMAIL ? member : null) },
  });
  const req = (url = "https://b2-b-distributer-agentic-solution-94ajvbigv.vercel.app/api/batches") => new Request(url);
  const code = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code);

  it("no session → the synthetic member; a real session wins; refused outside a SYNTHETIC TEST organisation", async () => {
    on();
    expect(await getActor(req(), ctx(null))).toEqual(synthetic);
    expect(await getActor(req(), ctx("real-user"))).toEqual({ userId: "real-user", orgId: "real-org" });
    expect(await code(getActor(req(), ctx(null, null)))).toBe("FORBIDDEN");
  });

  it("Production with the same variable set: sign-in required", async () => {
    on();
    vi.stubEnv("VERCEL_ENV", "production");
    expect(await code(getActor(req("https://b2-b-distributer-agentic-solution.vercel.app/api/batches"), ctx(null)))).toBe("UNAUTHENTICATED");
  });
});
