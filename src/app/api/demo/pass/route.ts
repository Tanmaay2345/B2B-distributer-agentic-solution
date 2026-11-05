import { z } from "zod";
import { DEMO_PASS_COOKIE, DEMO_PASS_TTL_MS } from "@/server/demo-pass";
import { handle } from "@/server/http";
import { scoped } from "@/server/route";

const Body = z.object({ challenge: z.string().max(200), solution: z.string().max(32) }).strict();

/** A challenge for the demo visitor's browser to solve (D-085). */
export async function GET(request: Request) {
  return handle(() => scoped(request).demoChallenge());
}

/** A solved challenge → a signed pass, in a cookie the page's scripts cannot read. */
export async function POST(request: Request) {
  let cookie = "";
  const response = await handle(async () => {
    const { value } = await scoped(request).issueDemoPass(Body.parse(await request.json()));
    cookie = `${DEMO_PASS_COOKIE}=${value}; Path=/api; Max-Age=${DEMO_PASS_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Strict`;
    return { issued: true };
  });
  if (cookie) response.headers.set("Set-Cookie", cookie);
  return response;
}
