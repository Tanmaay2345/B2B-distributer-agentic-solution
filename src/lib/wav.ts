/**
 * Minimal PCM WAV encoding, shared by the browser recorder and the tests.
 * Browsers record WebM/Opus, which Gnani does not accept (D-028), so the voice
 * control captures raw samples and sends 16 kHz mono 16-bit WAV instead.
 */

export const WAV_SAMPLE_RATE = 16_000;

/** Wraps 16-bit mono PCM bytes in a 44-byte RIFF/WAVE header. */
export function wavFromPcm16(pcm: Uint8Array, sampleRate = WAV_SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const dv = new DataView(out.buffer);
  const ascii = (o: number, s: string) => [...s].forEach((c, i) => (out[o + i] = c.charCodeAt(0)));
  ascii(0, "RIFF");
  dv.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  dv.setUint32(16, 16, true); // fmt chunk size
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true); // byte rate
  dv.setUint16(32, 2, true); // block align
  dv.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  dv.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/** Downsamples float samples (-1..1) to `targetRate` and encodes them as a WAV file. */
export function encodeWav(samples: Float32Array, inputRate: number, targetRate = WAV_SAMPLE_RATE): Uint8Array {
  const ratio = inputRate / targetRate;
  const length = Math.max(0, Math.floor(samples.length / ratio));
  const pcm = new Uint8Array(length * 2);
  const dv = new DataView(pcm.buffer);
  for (let i = 0; i < length; i++) {
    // Average the input samples that fall into this output sample (simple low-pass).
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end && j < samples.length; j++) sum += samples[j];
    const s = Math.max(-1, Math.min(1, sum / (end - start)));
    dv.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return wavFromPcm16(pcm, targetRate);
}

/** The data chunk of a WAV file (used by the offline mock to read its text stand-in). */
export function wavData(bytes: Uint8Array): Uint8Array | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (bytes.length < 12 || id(0) !== "RIFF" || id(8) !== "WAVE") return null;
  for (let o = 12; o + 8 <= bytes.length; ) {
    const size = dv.getUint32(o + 4, true);
    if (id(o) === "data") return bytes.subarray(o + 8, Math.min(bytes.length, o + 8 + size));
    o += 8 + size + (size % 2);
  }
  return null;
}

/** Format and loudness of a PCM16 WAV, for diagnosing recordings without speech recognition. */
export function describeWav(bytes: Uint8Array): { sampleRate: number; channels: number; bitsPerSample: number; seconds: number; peakDbfs: number; rmsDbfs: number } | null {
  const data = wavData(bytes);
  if (!data || bytes.length < 36) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const channels = dv.getUint16(22, true);
  const sampleRate = dv.getUint32(24, true);
  const bitsPerSample = dv.getUint16(34, true);
  if (bitsPerSample !== 16 || channels < 1 || sampleRate < 1) return null;
  const pcm = new DataView(data.buffer, data.byteOffset, data.byteLength - (data.byteLength % 2));
  let peak = 0;
  let sum = 0;
  const n = pcm.byteLength / 2;
  for (let i = 0; i < n; i++) {
    const s = Math.abs(pcm.getInt16(i * 2, true)) / 32768;
    peak = Math.max(peak, s);
    sum += s * s;
  }
  const db = (x: number) => (x > 0 ? Math.round(20 * Math.log10(x) * 10) / 10 : -Infinity);
  return { sampleRate, channels, bitsPerSample, seconds: n / channels / sampleRate, peakDbfs: db(peak), rmsDbfs: db(n ? Math.sqrt(sum / n) : 0) };
}

/**
 * TEST/DEV ONLY: a valid WAV whose "samples" are the UTF-8 bytes of `text`, so the
 * offline mock speech provider can "hear" that sentence. Duration ≈ bytes / 32000 s.
 */
export function textAsWav(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  return wavFromPcm16(bytes.length % 2 ? new Uint8Array([...bytes, 32]) : bytes);
}
