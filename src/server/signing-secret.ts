import { randomBytes } from "node:crypto";

/**
 * D-162 (Docker verification, 2026-11-30): the secret that signs the app's short-lived tokens (the voice upload request,
 * D-152; the demo visitor pass, D-085).
 *
 *   * A deployment with Supabase signs with SUPABASE_SECRET_KEY, and in production refuses to sign without it (fail
 *     closed: never an empty or well-known key). Unchanged.
 *   * Outside production: the fixed development key, as before (tests and `next dev`).
 *   * The self-contained local setup — production build, local storage (PERSISTENCE=local) and the local demo user
 *     (AUTH_MODE=dev), as `docker compose up` runs it — has no Supabase and so no secret. It signs with a random key
 *     made when the server starts and kept only in memory: never written, never the same twice, so a token cannot be
 *     made outside this server. A restart only voids tokens still pending (a voice request expires in 10 minutes).
 *
 * Measured: without this, every voice upload request in the Docker demo failed with HTTP 500 ("no signing key").
 */
let processKey: string | null = null;

export function signingSecret(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SUPABASE_SECRET_KEY) return env.SUPABASE_SECRET_KEY;
  if (env.NODE_ENV !== "production") return "local-only";
  if ((env.PERSISTENCE || "local") === "local" && env.AUTH_MODE === "dev") return (processKey ??= randomBytes(32).toString("base64url"));
  return "";
}
