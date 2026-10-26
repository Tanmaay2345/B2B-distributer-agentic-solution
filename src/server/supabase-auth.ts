import { createServerClient, parseCookieHeader } from "@supabase/ssr";
import type { IdentityVerifier } from "./auth";

/**
 * Verifies a Supabase Auth session on the server (AUTH_MODE=supabase).
 *
 * The token comes from the `Authorization: Bearer` header or from the session cookie the
 * sign-in page set (@supabase/ssr format). `auth.getClaims()` checks the JWT signature —
 * against the project's published signing keys (asymmetric keys) or, for projects still
 * on the legacy shared secret, by asking the Auth server — so a forged or expired token
 * is never trusted. Only the publishable key is used here; no secret is needed.
 */
export class SupabaseIdentity implements IdentityVerifier {
  constructor(private url: string, private publishableKey: string) {}

  async verifiedUserId(request: Request): Promise<string | null> {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const client = createServerClient(this.url, this.publishableKey, {
      cookies: {
        getAll: () => parseCookieHeader(request.headers.get("cookie") ?? "").map((c) => ({ name: c.name, value: c.value ?? "" })),
        setAll: () => {}, // route handlers never rewrite the session; src/proxy.ts refreshes it on page loads
      },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    try {
      const { data, error } = bearer ? await client.auth.getClaims(bearer) : await client.auth.getClaims();
      const claims = data?.claims;
      if (error || !claims || claims.role !== "authenticated" || typeof claims.sub !== "string") return null;
      return claims.sub;
    } catch {
      return null; // unreachable Auth server or malformed token: not signed in
    }
  }
}
