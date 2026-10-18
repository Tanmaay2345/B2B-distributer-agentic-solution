import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtractor } from "./container";
import { ExtractionError } from "./ports";

afterEach(() => vi.unstubAllEnvs());

describe("extraction provider selection", () => {
  it("defaults to the disabled provider when nothing is configured", async () => {
    vi.stubEnv("EXTRACTION_PROVIDER", "");
    const extractor = createExtractor();
    expect(extractor.provider).toBe("disabled");
    await expect(extractor.extract({ bytes: new Uint8Array([1]), mimeType: "image/png" })).rejects.toBeInstanceOf(ExtractionError);
  });

  it("only uses the paid provider on explicit opt-in", () => {
    expect(createExtractor("claude").provider).toBe("anthropic");
    expect(createExtractor("fixture").demo).toBe(true);
    expect(() => createExtractor("openai")).toThrow(/Unknown EXTRACTION_PROVIDER/);
  });
});
