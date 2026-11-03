import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { proxy } from "./proxy";

/** D-063: pages are not redirected to /login; the API keeps verifying the session itself (auth.test.ts). */
describe("page proxy", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("lets a signed-out visitor open a page instead of redirecting to /login", async () => {
    vi.stubEnv("AUTH_MODE", "supabase");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("PREVIEW_DEMO_SESSION", "");
    const response = await proxy(new NextRequest("https://app.example.com/documents"));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });
});
