import type { Field, FieldSnapshot, FieldSource, Presence } from "./types";

const DEVANAGARI_DIGITS = "०१२३४५६७८९";

/** Converts Devanagari digits to ASCII so "१२" reads as "12". */
function asciiDigits(input: string): string {
  return input.replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)));
}

/**
 * Parses a plain decimal number. Returns null for anything ambiguous
 * (fractions, ranges, words), so the caller can mark the value "unclear"
 * instead of guessing.
 */
export function parsePlainNumber(input: string): number | null {
  const cleaned = asciiDigits(input).trim().replace(/,/g, "").replace(/^(rs\.?|₹)\s*/i, "");
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  return Number(cleaned);
}

/**
 * Canonical units. Provisional: the real unit set comes from Diamond's
 * Items Setup (OPEN-Q16). Unknown units are kept as written and flagged.
 */
const UNIT_SYNONYMS: Record<string, string[]> = {
  case: ["case", "cases", "cs", "c/s", "cse"],
  box: ["box", "boxes", "bx", "bxs"],
  packet: ["packet", "packets", "pkt", "pkts", "pack", "packs", "pk"],
  piece: ["piece", "pieces", "pc", "pcs", "nos", "no", "unit", "units"],
  dozen: ["dozen", "doz", "dz"],
  carton: ["carton", "cartons", "ctn", "ctns"],
  bag: ["bag", "bags"],
  strip: ["strip", "strips"],
  bundle: ["bundle", "bundles", "bdl"],
  kg: ["kg", "kgs", "kilo", "kilogram"],
  g: ["g", "gm", "gms", "gram", "grams"],
  litre: ["l", "ltr", "litre", "liter", "litres", "liters"],
  ml: ["ml"],
};

const UNIT_LOOKUP = new Map<string, string>(
  Object.entries(UNIT_SYNONYMS).flatMap(([canonical, list]) => list.map((s) => [s, canonical])),
);

export const KNOWN_UNITS = Object.keys(UNIT_SYNONYMS);

/** Returns the canonical unit, or null if the unit is not in the provisional list. */
export function normaliseUnit(input: string): string | null {
  const key = input.trim().toLowerCase().replace(/\.$/, "");
  return UNIT_LOOKUP.get(key) ?? null;
}

export function isKnownUnit(unit: string): boolean {
  return KNOWN_UNITS.includes(unit);
}

export function emptyField<T>(status: Presence = "missing", source: FieldSource = "manual"): Field<T> {
  return { status, value: null, raw: null, source };
}

/**
 * Builds a text field. A "present" status with an empty value is downgraded to
 * "missing" so a blank can never masquerade as a confirmed value.
 */
export function textField(
  status: Presence,
  value: string | null,
  raw: string | null,
  source: FieldSource,
): Field<string> {
  const trimmed = value?.trim() ?? "";
  if (status === "present") {
    if (!trimmed) return { status: "missing", value: null, raw, source };
    return { status, value: trimmed, raw: raw ?? trimmed, source };
  }
  return { status, value: null, raw: raw?.trim() || null, source };
}

/** Builds a numeric field. Unparseable "present" values become "unclear" (never guessed). */
export function numberField(
  status: Presence,
  value: string | number | null,
  raw: string | null,
  source: FieldSource,
): Field<number> {
  if (status !== "present") return { status, value: null, raw: raw?.trim() || null, source };
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { status, value, raw: raw ?? String(value), source }
      : { status: "unclear", value: null, raw, source };
  }
  const text = value?.trim() ?? "";
  if (!text) return { status: "missing", value: null, raw, source };
  const parsed = parsePlainNumber(text);
  if (parsed === null) return { status: "unclear", value: null, raw: raw ?? text, source };
  return { status, value: parsed, raw: raw ?? text, source };
}

/** Builds a unit field, normalising known abbreviations but keeping unknown units as written. */
export function unitField(
  status: Presence,
  value: string | null,
  raw: string | null,
  source: FieldSource,
): Field<string> {
  const base = textField(status, value, raw, source);
  if (base.status !== "present" || base.value === null) return base;
  return { ...base, value: normaliseUnit(base.value) ?? base.value };
}

export function snapshot(field: Field<string | number>): FieldSnapshot {
  return { status: field.status, value: field.value === null ? null : String(field.value), raw: field.raw };
}

/**
 * Carries the originally extracted content forward when a field is corrected,
 * so the first AI reading is never lost (traceability, G3).
 */
export function withOriginal<T>(previous: Field<T>, next: Field<T>): Field<T> {
  const original = previous.original ?? (previous.source === "extracted" ? snapshot(previous as Field<string | number>) : null);
  return { ...next, original };
}

export function displayValue(field: Field<string | number>): string {
  if (field.status === "present") return String(field.value);
  if (field.status === "unclear") return field.raw ? `? ${field.raw}` : "?";
  if (field.status === "not_applicable") return "N/A";
  return "";
}
