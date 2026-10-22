import { describe, expect, it } from "vitest";
import { biasVocabulary, sniffAudio, wavDurationSeconds } from "@/server/voice/ports";
import { encodeWav, textAsWav, wavData, wavFromPcm16 } from "./wav";

describe("browser WAV encoding (Gnani does not accept WebM)", () => {
  it("encodes 1 s of 48 kHz audio as 16 kHz mono 16-bit PCM", () => {
    const samples = new Float32Array(48_000).map((_, i) => Math.sin(i / 10));
    const wav = encodeWav(samples, 48_000);
    expect(sniffAudio(wav)).toBe("audio/wav");
    expect(wav.length).toBe(44 + 16_000 * 2);
    const dv = new DataView(wav.buffer);
    expect(dv.getUint16(20, true)).toBe(1); // PCM
    expect(dv.getUint16(22, true)).toBe(1); // mono
    expect(dv.getUint32(24, true)).toBe(16_000);
    expect(dv.getUint16(34, true)).toBe(16);
    expect(wavDurationSeconds(wav)).toBeCloseTo(1, 3);
  });

  it("clips out-of-range samples instead of wrapping around", () => {
    const wav = encodeWav(new Float32Array([2, -2]), 16_000);
    const dv = new DataView(wav.buffer);
    expect(dv.getInt16(44, true)).toBe(32767);
    expect(dv.getInt16(46, true)).toBe(-32768);
  });

  it("measures duration from the header and rejects files that are not plain RIFF/WAVE", () => {
    expect(wavDurationSeconds(wavFromPcm16(new Uint8Array(32_000 * 25)))).toBeCloseTo(25);
    expect(wavDurationSeconds(new TextEncoder().encode("RIFF\0\0\0\0WAVE"))).toBeNull();
    expect(wavDurationSeconds(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("round-trips the test stand-in text through the data chunk", () => {
    expect(new TextDecoder().decode(wavData(textAsWav("Set Maggi to 5"))!).trim()).toBe("Set Maggi to 5");
  });

  it("builds a Gnani-compatible bias list: single letter-only words, deduplicated, at most 100", () => {
    expect(biasVocabulary(["Parle-G 70g", "Parle-G 70g", "Sri Sai Krupa Mart"])).toEqual(["Parle", "Sri", "Sai", "Krupa", "Mart"]);
    expect(biasVocabulary(Array.from({ length: 300 }, (_, i) => `Name${"abcdefghij"[i % 10]}${"abcdefghij"[Math.floor(i / 10) % 10]}${"abc"[Math.floor(i / 100)]}`))).toHaveLength(100);
  });
});
