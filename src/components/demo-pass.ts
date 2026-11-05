"use client";

import { ApiError, api, postJson } from "./api";

/** Finds a value whose hash with the challenge starts with `difficulty` zero bits. */
export async function solveChallenge(challenge: string, difficulty: number): Promise<string> {
  const encoder = new TextEncoder();
  for (let n = 0; ; n++) {
    const solution = n.toString(36);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${challenge}:${solution}`)));
    let bits = 0;
    for (const byte of hash) {
      if (byte === 0) {
        bits += 8;
        continue;
      }
      bits += Math.clz32(byte) - 24;
      break;
    }
    if (bits >= difficulty) return solution;
  }
}

/**
 * Runs an action that may need a demo pass (D-085). Only a demo visitor without a valid pass is refused, so everyone
 * else never does this work; the browser then gets a pass by itself and tries once more. Nothing is typed.
 */
export async function withDemoPass<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (e) {
    if ((e as ApiError).code !== "DEMO_PASS_REQUIRED") throw e;
    const { challenge, difficulty } = await api<{ challenge: string; difficulty: number }>("/api/demo/pass");
    await postJson("/api/demo/pass", { challenge, solution: await solveChallenge(challenge, difficulty) });
    return action();
  }
}
