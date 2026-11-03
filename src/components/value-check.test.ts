import { describe, expect, it } from "vitest";
import { valueCheckLabel } from "./value-check";

describe("value-check label (D-033, D-068)", () => {
  it("names every sound-alike number, so the employee types the exact one", () => {
    expect(valueCheckLabel({ field: "quantity", value: "34", before: "24", mustRetype: true, alternatives: ["30"] })).toBe("34 or 30? Type the exact quantity:");
  });
  it("keeps the earlier wording when nothing sounds alike", () => {
    expect(valueCheckLabel({ field: "quantity", value: "34", before: "24", mustRetype: true })).toBe("Type the quantity you meant (it may have been misheard):");
    expect(valueCheckLabel({ field: "rate", value: "48", before: null })).toBe("New rate — check it, or correct it here:");
  });
});
