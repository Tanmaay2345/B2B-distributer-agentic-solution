import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Supabase session upkeep for page requests (AUTH_MODE=supabase only; otherwise a no-op).
 * Refreshes the session cookie when the access token is about to expire. Signed-out visitors are not
 * redirected (D-063): pages open and offer sign-in inline. API routes are deliberately NOT matched: they verify the
 * session themselves (src/server/auth.ts), and uploads must reach the route's own size check (4 MB, D-057).
 */
export async function proxy(request: NextRequest) {
  if (process.env.AUTH_MODE !== "supabase") return NextResponse.next();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  // Not configured (or .env.local placeholders not filled in): the API refuses every request; the login page explains why.
  if (!url || !key || /PASTE_|_HERE\b/.test(url + key)) return NextResponse.next();

  let response = NextResponse.next({ request });
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookies) => {
        for (const { name, value } of cookies) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookies) response.cookies.set(name, value, options);
      },
    },
  });
  // Verifies the token (and refreshes it through setAll when needed).
  await supabase.auth.getClaims();
  // D-063: signed-out visitors are no longer sent to /login. Pages open (data areas show a sign-in panel);
  // every API route still verifies the session itself, so no data is readable or changeable without signing in.
  return response;
}

/**
 * Only a browser holding a Supabase session has anything to refresh (D-087): running this for everyone sent every
 * signed-out page view to the server's region. The cookie name carries the public project ref (must match
 * NEXT_PUBLIC_SUPABASE_URL; Next.js needs it literal here) and may be split in parts.
 */
export const config = {
  // Pages only: not /api, not Next.js assets, not files in /public.
  matcher: [
    { source: "/((?!api/|_next/|figma/|favicon\\.ico).*)", has: [{ type: "cookie", key: "sb-bfzpkeodgqlqelrsvdoi-auth-token" }] },
    { source: "/((?!api/|_next/|figma/|favicon\\.ico).*)", has: [{ type: "cookie", key: "sb-bfzpkeodgqlqelrsvdoi-auth-token.0" }] },
  ],
};
