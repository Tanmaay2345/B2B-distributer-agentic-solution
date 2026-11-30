import { describe, expect, it } from "vitest";
import { signingSecret } from "./signing-secret";
import { issueUploadAction, verifyUploadAction } from "./voice-upload";

/**
 * D-162: the Docker demo (production build, local storage, local demo user, no Supabase) failed every voice upload
 * request with "no signing key". It now signs with a per-process random key; a Supabase deployment is unchanged.
 */
const DOCKER = { NODE_ENV: "production", PERSISTENCE: "local", AUTH_MODE: "dev" } as unknown as NodeJS.ProcessEnv;
const actor = { orgId: "dev-org", userId: "dev-user" };
const now = new Date("2026-11-30T09:00:00Z");
const issue = (env: NodeJS.ProcessEnv) => issueUploadAction({ ...actor, documentType: "retailer_invoice", requestId: "r1", conversationId: null }, now, env);

describe("signing secret (D-162)", () => {
  it("the Docker demo can issue a voice upload request, and only this server can verify it", () => {
    const { token } = issue(DOCKER);
    expect(verifyUploadAction(token, actor, now, DOCKER).ok).toBe(true);
    // Not the well-known development key: a token made with it is refused.
    const forged = issue({ NODE_ENV: "test" } as unknown as NodeJS.ProcessEnv).token;
    expect(verifyUploadAction(forged, actor, now, DOCKER)).toEqual({ ok: false, code: "ACTION_INVALID" });
  });

  it("the local key is random, kept for the life of the server, and never the development key", () => {
    const a = signingSecret(DOCKER);
    expect(a).toBe(signingSecret(DOCKER));
    expect(a).not.toBe("local-only");
    expect(a.length).toBeGreaterThanOrEqual(40);
  });

  it("a deployment with Supabase still signs with its own secret, and fails closed without it", () => {
    expect(signingSecret({ NODE_ENV: "production", PERSISTENCE: "supabase", AUTH_MODE: "supabase", SUPABASE_SECRET_KEY: "s" } as unknown as NodeJS.ProcessEnv)).toBe("s");
    const missing = { NODE_ENV: "production", PERSISTENCE: "supabase", AUTH_MODE: "supabase" } as unknown as NodeJS.ProcessEnv;
    expect(signingSecret(missing)).toBe("");
    expect(() => issue(missing)).toThrow("no signing key");
    // A production build that is not the local demo (no dev user) also refuses.
    expect(signingSecret({ NODE_ENV: "production", PERSISTENCE: "local" } as unknown as NodeJS.ProcessEnv)).toBe("");
  });

  it("outside production the development key is unchanged", () => {
    expect(signingSecret({ NODE_ENV: "development" } as unknown as NodeJS.ProcessEnv)).toBe("local-only");
  });
});
