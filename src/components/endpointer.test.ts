import { describe, expect, it } from "vitest";
import { ENDPOINT_DEFAULTS, Endpointer } from "./endpointer";

/** D-080: end-of-speech decisions from loudness readings (~85 ms apart) on the recording's clock. */
const clocks = new WeakMap<Endpointer, number>();
function run(ep: Endpointer, steps: [level: number, ms: number][]) {
  let t = clocks.get(ep) ?? 0;
  let last = t === 0 ? ep.push(0.004, 0) : ep.push(0.004, t);
  const decidedAt: number[] = [];
  for (const [level, ms] of steps) {
    for (let e = 0; e < ms; e += 85) {
      t += 85;
      last = ep.push(level, t);
      if (last.decision && decidedAt.length === 0) decidedAt.push(t);
    }
  }
  clocks.set(ep, t);
  return { last, at: decidedAt[0] ?? null };
}

describe("end-of-speech detection (D-080)", () => {
  it("defaults: pauses up to 5 s never end a command; 6 s of quiet after speech does", () => {
    expect(ENDPOINT_DEFAULTS).toMatchObject({ endOfSpeechMs: 6000, pauseNoticeMs: 1500, noSpeechTimeoutMs: 12000, maxRecordingMs: 28000 });
    const ep = new Endpointer();
    const r = run(ep, [[0.004, 300], [0.08, 1000], [0.004, 5000], [0.08, 1000], [0.004, 5900]]);
    expect(r.last.decision).toBeNull();
    expect(r.last.state).toBe("paused");
    expect(run(ep, [[0.004, 300]]).last.decision).toBe("end_of_speech");
  });

  it("reports the pause and the time left, and resets when speech resumes", () => {
    const ep = new Endpointer();
    let r = run(ep, [[0.004, 300], [0.08, 1000], [0.004, 2000]]);
    expect(r.last).toMatchObject({ state: "paused", heardSpeech: true });
    expect(r.last.pauseMs).toBeGreaterThanOrEqual(1900);
    expect(r.last.endsInMs).toBeLessThanOrEqual(4100);
    r = run(ep, [[0.08, 300]]);
    expect(r.last).toMatchObject({ state: "speaking", pauseMs: 0, endsInMs: null });
  });

  it("learns the noise level: a noisy room's quiet is quiet, and speech must be above the noise", () => {
    const ep = new Endpointer();
    const r = run(ep, [[0.03, 400], [0.03, 3000]]);
    expect(r.last.heardSpeech).toBe(false); // steady noise is not speech
    expect(r.last.noiseLevel).toBeGreaterThan(0.02);
    expect(run(ep, [[0.2, 1000]]).last.state).toBe("speaking");
  });

  it("a steady hum between the speech and silence levels cannot hold the command open", () => {
    const ep = new Endpointer();
    // Speech, then a hum at ~2× the noise floor (below speech, above silence) for longer than the end-of-speech time.
    const r = run(ep, [[0.004, 300], [0.08, 1500], [0.01, 6800]]);
    expect(r.last.decision).toBe("end_of_speech");
  });

  it("safeguards: no speech at all stops without anything to send; speech is capped at the maximum", () => {
    const silent = new Endpointer();
    const r = run(silent, [[0.004, 12100]]);
    expect(r.last.decision).toBe("no_speech");
    expect(silent.speechRange()).toBeNull();
    const talker = new Endpointer({ maxRecordingMs: 8000 });
    expect(run(talker, [[0.004, 300], [0.08, 8000]]).last.decision).toBe("max_duration");
  });

  it("the range to send keeps a little before the first and after the last speech, not the trailing quiet", () => {
    const ep = new Endpointer();
    run(ep, [[0.004, 1000], [0.08, 2000], [0.004, 6200]]);
    const range = ep.speechRange()!;
    expect(range.startMs).toBeGreaterThan(400);
    expect(range.startMs).toBeLessThan(1000);
    expect(range.endMs).toBeGreaterThan(3000);
    expect(range.endMs).toBeLessThan(3900);
  });

  it("the parts to send keep every stretch of speech in order, with long pauses shortened to a short gap", () => {
    const ep = new Endpointer();
    run(ep, [[0.004, 500], [0.08, 1200], [0.004, 5000], [0.08, 900], [0.004, 300], [0.08, 600], [0.004, 4000], [0.08, 900], [0.004, 6200]]);
    const parts = ep.speechSegments()!;
    expect(parts).toHaveLength(3); // the 0.3 s gap inside a word group stays; the 5 s and 4 s pauses split
    for (let i = 1; i < parts.length; i++) expect(parts[i].startMs).toBeGreaterThan(parts[i - 1].endMs);
    const sent = parts.reduce((n, x) => n + (x.endMs - x.startMs), 0);
    expect(sent).toBeGreaterThan(4000);
    expect(sent).toBeLessThan(7000); // ~4.2 s of speech plus short joins, of ~19.6 s recorded
    expect(new Endpointer().speechSegments()).toBeNull();
  });

  it("D-081: a short quiet marks the words so far ready to check; the threshold adapts to the speaker's gaps", () => {
    const fast = new Endpointer();
    let r = run(fast, [[0.004, 300], [0.08, 600], [0.004, 150], [0.08, 600], [0.004, 600]]);
    expect(r.last.segmentReady).toBe(false);
    r = run(fast, [[0.004, 400]]);
    expect(r.last.segmentReady).toBe(true); // ~0.85–0.95 s: 550 + 1.5 × the ~0.2–0.25 s gap
    expect(r.last.earlyMs).toBeLessThanOrEqual(950);
    const slow = new Endpointer();
    r = run(slow, [[0.004, 300], [0.08, 400], [0.004, 700], [0.08, 400], [0.004, 700], [0.08, 400], [0.004, 1200]]);
    expect(r.last.earlyMs).toBe(1400);
    expect(r.last.segmentReady).toBe(false);
  });

  it("D-081: parts are cut once; speech after a cut is a new part, and the long-pause fallback still applies", () => {
    const ep = new Endpointer();
    run(ep, [[0.004, 300], [0.08, 1200], [0.004, 900]]);
    const first = ep.cutSegment()!;
    expect(first).toHaveLength(1);
    expect(ep.cutSegment()).toBeNull(); // nothing new
    expect(ep.current().segmentReady).toBe(false);
    expect(ep.speechSinceCut).toBe(false);
    run(ep, [[0.08, 1000]]);
    expect(ep.speechSinceCut).toBe(true);
    const r = run(ep, [[0.004, 900]]);
    expect(r.last.segmentReady).toBe(true);
    const second = ep.cutSegment()!;
    expect(second[0].startMs).toBeGreaterThanOrEqual(first[0].endMs);
    expect(run(ep, [[0.004, 5300]]).last.decision).toBe("end_of_speech");
    expect(ep.remainingParts()).toBeNull();
  });

  it("thresholds are configurable", () => {
    const quick = new Endpointer({ endOfSpeechMs: 2500 });
    expect(run(quick, [[0.004, 300], [0.08, 1000], [0.004, 2600]]).last.decision).toBe("end_of_speech");
  });
});
