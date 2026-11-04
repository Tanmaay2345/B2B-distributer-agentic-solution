import type { Proposal } from "@/domain/actions";

/** What the number field asks: which sound-alike numbers were possible (D-068), or that it may have been misheard (D-033). */
export function valueCheckLabel(check: NonNullable<Proposal["valueCheck"]>, lang: "english" | "hinglish" = "english"): string {
  if (lang === "hinglish") {
    const what = check.field === "rate" ? "rate" : "quantity";
    if (check.alternatives?.length) return `${[check.value, ...check.alternatives].join(" ya ")}? Sahi ${what} type kijiye:`;
    return check.mustRetype ? `Jo ${what} aap chahte hain, woh type kijiye (shayad galat suna gaya ho):` : `Nayi ${what} — check kijiye, ya yahan theek kijiye:`;
  }
  if (check.alternatives?.length) return `${[check.value, ...check.alternatives].join(" or ")}? Type the exact ${check.field}:`;
  return check.mustRetype ? `Type the ${check.field} you meant (it may have been misheard):` : `New ${check.field} — check it, or correct it here:`;
}
