import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { signingSecret } from "./signing-secret";

/**
 * Demo visitor pass (D-085). Before a demo visitor can use paid reading, their browser solves a small proof-of-work
 * challenge and gets a signed, HttpOnly pass. This is what stops a new session from being a new allowance: passes are
 * issued within a per-network and an overall daily limit, so clearing a cookie costs a pass, and passes run out.
 * The work only slows scripted requests; it is the issuing limit that does the real job. No third party is involved.
 */
export const DEMO_PASS_COOKIE = "demo_pass";
export const DEMO_PASS_TTL_MS = 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;

const key = (env: NodeJS.ProcessEnv, purpose: string) => {
  const secret = signingSecret(env); // D-162: Supabase secret; dev key outside production; per-process key for the local demo
  if (!secret) throw new Error("no signing key"); // fail closed: never sign with an empty key
  return createHmac("sha256", secret).update(`demo-pass:${purpose}`).digest();
};
const sign = (env: NodeJS.ProcessEnv, purpose: string, text: string) => createHmac("sha256", key(env, purpose)).update(text).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function newChallenge(difficulty: number, now: Date, env: NodeJS.ProcessEnv = process.env): { challenge: string; difficulty: number } {
  const body = `${now.getTime() + CHALLENGE_TTL_MS}.${difficulty}.${randomBytes(16).toString("base64url")}`;
  return { challenge: `${body}.${sign(env, "challenge", body)}`, difficulty };
}

/** Leading zero bits of a SHA-256 digest. */
function zeroBits(hash: Buffer): number {
  let bits = 0;
  for (const byte of hash) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/** The challenge's nonce when it is genuine, unexpired and solved; otherwise null. Single use is enforced in storage. */
export function verifySolution(challenge: string, solution: string, now: Date, env: NodeJS.ProcessEnv = process.env): string | null {
  const parts = challenge.split(".");
  if (parts.length !== 4 || solution.length > 32) return null;
  const [expires, difficulty, nonce, mac] = parts;
  if (!same(mac, sign(env, "challenge", `${expires}.${difficulty}.${nonce}`)) || Number(expires) < now.getTime()) return null;
  const hash = createHash("sha256").update(`${challenge}:${solution}`).digest();
  return zeroBits(hash) >= Number(difficulty) ? nonce : null;
}

export function newPass(now: Date, env: NodeJS.ProcessEnv = process.env): { id: string; value: string; expiresAt: string } {
  const id = randomUUID();
  const expires = now.getTime() + DEMO_PASS_TTL_MS;
  const body = `${id}.${expires}`;
  return { id, value: `${body}.${sign(env, "pass", body)}`, expiresAt: new Date(expires).toISOString() };
}

/** The pass id from a request's cookie when it is genuine and unexpired; otherwise null. */
export function passIdOf(request: Request, now: Date, env: NodeJS.ProcessEnv = process.env): string | null {
  const value = request.headers.get("cookie")?.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${DEMO_PASS_COOKIE}=`))?.slice(DEMO_PASS_COOKIE.length + 1);
  const parts = value?.split(".");
  if (!parts || parts.length !== 3) return null;
  const [id, expires, mac] = parts;
  try {
    return same(mac, sign(env, "pass", `${id}.${expires}`)) && Number(expires) > now.getTime() ? id : null;
  } catch {
    return null;
  }
}
