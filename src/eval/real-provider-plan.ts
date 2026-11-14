import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ExtractionOutput } from "@/domain/extraction";
import { GEMINI_MAX_ATTEMPTS, GEMINI_MAX_OUTPUT_TOKENS } from "@/server/extractors/gemini";
import { CLOUD_VISION_MAX_ATTEMPTS } from "@/server/ocr/cloud-vision";
import { expectedOutput, imagePath, loadCases, SYNTHETIC_DIR, type SyntheticCase } from "./synthetic";
import { paidRunCeiling, PAID_INPUT_TOKENS_ESTIMATE } from "./long-cases";
import { estimateUnitCost } from "@/domain/provider-prices";

/**
 * D-142: the REAL-provider verification plan — synthetic slips only, read by the real Gemini and the real Cloud Vision
 * through the real job harness, scored against their answer keys. This module builds the cases and states the cost
 * ceiling; `scripts/real-provider-check.ts` runs them only with --allow-paid and an approved --max-cost-usd.
 *
 * The Cloud Vision cases make Gemini fail ON PURPOSE (file-name markers, D-138: Gemini is not called), so that the
 * fallback is exercised against the real Cloud Vision; Gemini's own failure handling is not what they measure.
 */
export type Via = "gemini" | "cloud-vision" | "refused";
export interface RealCase {
  id: string;
  /** What it checks, in one line. */
  purpose: string;
  /** The upload's file name (it carries the test marker where Gemini is to fail). */
  name: string;
  /** Which reader should end up reading it, or "refused" when nothing should be read. */
  via: Via;
  /** Synthetic slips, in page order (two or more make a PDF). */
  slips: string[];
  /** Exact duplicate of another case's file (the upload must be refused). */
  duplicateOf?: string;
  /** Billed units if Cloud Vision reads it (1 per image, 1 per PDF page). */
  visionPages: number;
}

export const REAL_CASES: readonly RealCase[] = [
  { id: "R1", purpose: "Gemini reads three retailers", name: "R1-s02-three-stores.png", via: "gemini", slips: ["s02-three-stores"], visionPages: 0 },
  { id: "R2", purpose: "Gemini reads Hindi and English mixed", name: "R2-s05-hindi-mixed.png", via: "gemini", slips: ["s05-hindi-mixed"], visionPages: 0 },
  { id: "R3", purpose: "Gemini 503 → Cloud Vision at once (look-alike retailer)", name: "R3-s06__fail_gemini_503__.png", via: "cloud-vision", slips: ["s06-similar-retailer"], visionPages: 1 },
  { id: "R4", purpose: "Gemini timeout → Cloud Vision (missing and unclear values)", name: "R4-s04__fail_gemini_timeout__.png", via: "cloud-vision", slips: ["s04-missing-and-unclear"], visionPages: 1 },
  { id: "R5", purpose: "Gemini 503 → Cloud Vision reads a 2-page PDF, both pages", name: "R5-two-pages__fail_gemini_503__.pdf", via: "cloud-vision", slips: ["s01-single-store-clean", "s03-ambiguous-row"], visionPages: 2 },
  { id: "R6", purpose: "A 6-page PDF is refused by Cloud Vision whole; nothing sent", name: "R6-six-pages__fail_gemini_503__.pdf", via: "refused", slips: ["s01-single-store-clean", "s03-ambiguous-row", "s04-missing-and-unclear", "s06-similar-retailer", "s01-single-store-clean", "s03-ambiguous-row"], visionPages: 0 },
  { id: "R7", purpose: "The same file uploaded again is refused; nothing read", name: "R7-duplicate-of-R1.png", via: "refused", slips: ["s02-three-stores"], duplicateOf: "R1", visionPages: 0 },
];

/** The answer key of a case: its slips' keys, in page order (retailer sections and lines as written). */
export function expectedFor(c: RealCase, cases: SyntheticCase[] = loadCases()): ExtractionOutput {
  const keys = c.slips.map((id) => expectedOutput(cases.find((x) => x.id === id)!));
  return { ...keys[0], retailer_groups: keys.flatMap((k) => k.retailer_groups), unassigned_rows: keys.flatMap((k) => k.unassigned_rows), document_notes: [] };
}

/** The file's bytes: the slip itself, or a PDF with one slip per page (built here, never stored). */
export async function bytesFor(c: RealCase, dir = SYNTHETIC_DIR): Promise<Uint8Array> {
  const cases = loadCases(dir);
  const png = (id: string) => readFileSync(imagePath(cases.find((x) => x.id === id)!, dir));
  if (c.slips.length === 1) return new Uint8Array(png(c.slips[0]));
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  for (const id of c.slips) {
    const img = await doc.embedPng(png(id));
    doc.addPage([img.width, img.height]).drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }
  return new Uint8Array(await doc.save());
}

/**
 * The most the run can cost at list price, before anything is sent. Null: a model without a listed price (refused).
 * Gemini: every Gemini case using all its requests, each billed for its input and the full output limit. Cloud Vision:
 * every page it could read, every attempt billed — the Cloud Vision cases, AND one page per Gemini case, because the
 * fallback is on for the whole run and a real Gemini failure on R1/R2 would send them to Cloud Vision too.
 */
export function realRunCeiling(model: string | null, cases: readonly RealCase[] = REAL_CASES, now = new Date()): { gemini: number; vision: number; total: number } | null {
  const geminiReadings = cases.filter((c) => c.via === "gemini").length;
  const gemini = paidRunCeiling({ model, documents: geminiReadings, requestsPerReading: GEMINI_MAX_ATTEMPTS, inputTokens: PAID_INPUT_TOKENS_ESTIMATE, maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS });
  const pages = cases.reduce((n, c) => n + c.visionPages + (c.via === "gemini" ? c.slips.length : 0), 0);
  const vision = estimateUnitCost("google-cloud-vision", pages * CLOUD_VISION_MAX_ATTEMPTS, now);
  if (!gemini || vision === null) return null;
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  return { gemini: gemini.ceilingUsd, vision: round(vision), total: round(gemini.ceilingUsd + vision) };
}

export const REAL_RESULTS_DIR = path.join(SYNTHETIC_DIR, "..", "results", "real");

/** The value an env file's text gives `name` (quotes and padding removed), or null. Never logged. */
export function envFileValue(envText: string, name: string): string | null {
  const line = envText.split("\n").find((l) => l.trim().startsWith(`${name}=`));
  const value = line?.trim().slice(name.length + 1).trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return value ? value : null;
}

const sameSecret = (a: string, b: string) => createHash("sha256").update(a.trim()).digest("hex") === createHash("sha256").update(b.trim()).digest("hex");

/**
 * Whether `key` is the GEMINI_API_KEY written in an env file's text (`.env.local`: possibly Production's). Compared by
 * hash; the value may be quoted or padded the way .env files allow. Never returns or logs either value.
 */
export function sameKeyAsEnvFile(envText: string, key: string): boolean {
  const written = envFileValue(envText, "GEMINI_API_KEY");
  return written !== null && sameSecret(written, key);
}

export const PROVIDER_KEYS = ["GEMINI_API_KEY", "GOOGLE_CLOUD_VISION_API_KEY"] as const;

/**
 * D-142: the keys the real-provider check is about to use must be EXACTLY the ones written in .env.providers.local.
 * `node --env-file` does not override a variable already set in the shell, so a key exported in the terminal (for
 * example Production's) would otherwise be used silently. Also refuses Production's Gemini key as written in
 * .env.local. Null when safe; otherwise why not (names only, never values).
 */
export function providerKeysProblem(env: NodeJS.ProcessEnv, providersFile: string | null, envLocal: string | null): string | null {
  if (providersFile === null) return "Create .env.providers.local (git-ignored) with GEMINI_API_KEY and GOOGLE_CLOUD_VISION_API_KEY.";
  for (const name of PROVIDER_KEYS) {
    const written = envFileValue(providersFile, name);
    const used = env[name]?.trim();
    if (!written) return `${name} is not written in .env.providers.local.`;
    if (!used || !sameSecret(written, used)) return `${name} in this terminal differs from the one in .env.providers.local (a value set in your shell overrides the file). Run "unset ${name}" and try again.`;
  }
  if (envLocal !== null && sameKeyAsEnvFile(envLocal, env.GEMINI_API_KEY!)) return "GEMINI_API_KEY is the one in .env.local (possibly Production's). Use the separate test key.";
  return null;
}
