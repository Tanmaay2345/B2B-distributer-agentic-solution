import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isLocalRequest, syntheticSessionEmail } from "./server/synthetic-session";

/**
 * Supabase session upkeep for page requests (AUTH_MODE=supabase only; otherwise a no-op).
 * Refreshes the session cookie when the access token is about to expire and sends
 * signed-out visitors to /login. API routes are deliberately NOT matched: they verify the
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
  const { data } = await supabase.auth.getClaims();
  const signedIn = Boolean(data?.claims?.sub);
  const path = request.nextUrl.pathname;
  // Local synthetic test session (D-053, development only): pages open; the API resolves the synthetic user.
  if (!signedIn && path !== "/login" && !(syntheticSessionEmail() && isLocalRequest(request.url))) {
    const login = request.nextUrl.clone();
    login.pathname = "/login";
    login.search = `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    return NextResponse.redirect(login);
  }
  return response;
}

export const config = {
  // Pages only: not /api, not Next.js assets, not files in /public.
  matcher: ["/((?!api/|_next/|figma/|favicon\\.ico).*)"],
};
