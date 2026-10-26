/**
 * LOCAL SYNTHETIC TEST SESSION (D-053) — development only, off unless explicitly set.
 *
 *   LOCAL_SYNTHETIC_SESSION=kirana-synthetic-b@example.com   (with AUTH_MODE=supabase, `next dev`)
 *
 * Lets the local app open without the sign-in screen by acting as one SYNTHETIC test user. It is not a
 * second auth system: the server resolves that user's real membership in the database, and the actor must
 * belong to an organisation named "SYNTHETIC TEST …" (scripts/supabase-synthetic-accounts.ts). Everything
 * after that — organisation scoping, confirmation, audit, Row Level Security — is unchanged.
 *
 * Never active when NODE_ENV is "production" (next build / next start) or on Vercel, never for a request
 * that does not come to localhost, never for an address that is not a synthetic test address, and never
 * when a real signed-in session is present (the real session wins). Pure: safe to import in the proxy.
 */
export const SYNTHETIC_ORG_PREFIX = "SYNTHETIC TEST";
const SYNTHETIC_EMAIL = /^kirana-synthetic-[a-z0-9-]{1,32}@example\.com$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

type Env = Record<string, string | undefined>;

/** The synthetic user's address when the local test session is switched on and allowed here; otherwise null. */
export function syntheticSessionEmail(env: Env = process.env): string | null {
  const value = env.LOCAL_SYNTHETIC_SESSION?.trim();
  if (!value) return null;
  if (env.NODE_ENV === "production" || env.VERCEL || env.VERCEL_ENV) return null;
  if (env.AUTH_MODE !== "supabase") return null;
  return SYNTHETIC_EMAIL.test(value) ? value : null;
}

/** Only requests addressed to this machine may use the local test session. */
export function isLocalRequest(url: string): boolean {
  try {
    return LOOPBACK.has(new URL(url).hostname);
  } catch {
    return false;
  }
}
