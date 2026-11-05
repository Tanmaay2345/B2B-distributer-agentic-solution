import { createHmac } from "node:crypto";

/**
 * Which network a demo visitor is on (D-084, D-085): a keyed hash of the address Vercel saw, so the database never holds
 * a raw address. Vercel sets this header itself; outside Vercel it is not trusted at all.
 *
 * It is a weak signal, in both directions. Many people can share one address (an office, a mobile carrier), so it must
 * not be treated as one person; and one person can change address at will, so it must not be what limits them. It is one
 * layer: the visitor pass identifies a browser, and the organisation and overall limits do not depend on either.
 */
export function networkKey(request: Request, env: NodeJS.ProcessEnv = process.env): string {
  const address = env.VERCEL ? request.headers.get("x-real-ip")?.trim() : undefined;
  if (!address) return "network:unknown"; // one strict shared bucket, never a free pass
  const scope = address.includes(":") ? address.split(":").slice(0, 4).join(":") : address; // an IPv6 user controls a whole /64
  return `network:${createHmac("sha256", env.SUPABASE_SECRET_KEY ?? "local").update(`reading-quota:${scope}`).digest("hex").slice(0, 32)}`;
}
