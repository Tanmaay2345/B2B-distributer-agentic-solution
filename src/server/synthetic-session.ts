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
 *
 * PREVIEW DEMO SESSION (D-058) — the same mechanism for a Vercel Preview, with its own switch:
 *
 *   PREVIEW_DEMO_SESSION=kirana-synthetic-b@example.com   (Vercel → Environment Variables → Preview only)
 *
 * Active only when Vercel reports VERCEL_ENV=preview (set by the platform, not by a visitor), AUTH_MODE=supabase,
 * and the address is a synthetic test address whose membership is in a SYNTHETIC TEST organisation. Never in Production (VERCEL_ENV=production), never locally, never with the
 * local switch. Vercel Deployment Protection is what keeps strangers out of the Preview; this only removes the
 * sign-in screen for people who can already open it, and only ever for synthetic data.
 *
 * PRODUCTION DEMO WORKSPACE (D-064) — a public demo on Production, with its own switch:
 *
 *   PRODUCTION_DEMO_SESSION=kirana-synthetic-a@example.com   (Vercel → Environment Variables → Production only)
 *
 * Active only when VERCEL_ENV=production, AUTH_MODE=supabase, and the address is a synthetic test address whose
 * membership is in a SYNTHETIC TEST organisation. Unlike the Preview, nothing keeps strangers out, so this actor is
 * marked `demoWorkspace`: the server refuses paid reading (Gemini) and paid voice (Gnani) for it. A real signed-in
 * session always wins, and real organisations are never reachable through it.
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

/** The synthetic user's address when the Preview demo session is switched on and allowed here; otherwise null. */
export function previewDemoEmail(env: Env = process.env): string | null {
  const value = env.PREVIEW_DEMO_SESSION?.trim();
  if (!value) return null;
  if (env.VERCEL_ENV !== "preview") return null;
  if (env.AUTH_MODE !== "supabase") return null;
  return SYNTHETIC_EMAIL.test(value) ? value : null;
}

/** The synthetic user's address when the Production demo workspace is switched on and allowed here; otherwise null. */
export function productionDemoEmail(env: Env = process.env): string | null {
  const value = env.PRODUCTION_DEMO_SESSION?.trim();
  if (!value) return null;
  if (env.VERCEL_ENV !== "production") return null;
  if (env.AUTH_MODE !== "supabase") return null;
  return SYNTHETIC_EMAIL.test(value) ? value : null;
}

export type FallbackKind = "local" | "preview" | "production-demo";

/**
 * The synthetic account a request without a sign-in session may act as: the local test session (localhost only),
 * the Preview demo session (a Vercel Preview only) or the Production demo workspace (Production only, no paid
 * calls). Null everywhere else. The request's host is not used on Vercel: behind it the host is not reliably the
 * public address, and VERCEL_ENV (set by the platform) already is.
 */
export function fallbackSessionEmail(url: string, env: Env = process.env): { email: string; kind: FallbackKind } | null {
  const local = syntheticSessionEmail(env);
  if (local && isLocalRequest(url)) return { email: local, kind: "local" };
  const preview = previewDemoEmail(env);
  if (preview) return { email: preview, kind: "preview" };
  const production = productionDemoEmail(env);
  if (production) return { email: production, kind: "production-demo" };
  return null;
}
