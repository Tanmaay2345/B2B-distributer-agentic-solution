/**
 * Pause-tolerant end-of-speech detection (D-080, D-081). Fed the microphone's loudness (RMS) about ten times a second, it
 * decides — from the audio only — when a spoken command has ended:
 *
 *   - it learns the room's noise level first (and keeps following it), so a fan or shop noise is not "speech" and a
 *     quiet voice is not "silence";
 *   - speech must last a moment (not a click) before a command counts as started;
 *   - a quiet stretch after speech is a PAUSE, not the end: natural pauses of 2–5 seconds (thinking of a product name,
 *     looking at the slip) keep the microphone open; only `endOfSpeechMs` of continuous quiet after the last speech
 *     ends the sentence;
 *   - limits are safeguards only: nothing said at all for `noSpeechTimeoutMs` stops WITHOUT sending, and the recording
 *     never exceeds `maxRecordingMs` (the speech service accepts at most 30 s).
 *
 * Times are the recording's own clock (samples captured), not the wall clock, so a busy page cannot cut a sentence.
 * It never sends anything itself; the caller sends the recording once, trimmed to `speechRange()`.
 */

export interface EndpointConfig {
  /** First stretch used to learn the noise level. */
  calibrationMs: number;
  /** Speech is louder than noise × this (and at least `minSpeechLevel`). */
  speechFactor: number;
  minSpeechLevel: number;
  /** Silence is quieter than noise × this (and at most just under the speech level). In between: no change. */
  silenceFactor: number;
  /** Speech must last this long in total before a command counts as started (a cough or click does not). */
  minSpeechMs: number;
  /** After this much quiet, the screen says "take your time, still listening". */
  pauseNoticeMs: number;
  /** Continuous quiet after the last speech that ends the sentence. Longer than a natural pause. */
  endOfSpeechMs: number;
  /** Nothing said at all for this long: stop listening and send nothing. */
  noSpeechTimeoutMs: number;
  /** Safeguard: the recording stops here even while someone is speaking (speech service limit is 30 s). */
  maxRecordingMs: number;
  /** Audio kept before the first and after the last speech when trimming. */
  keepBeforeMs: number;
  keepAfterMs: number;
  /** A pause longer than this is shortened before sending (speech recognition garbles long silences). */
  joinGapMs: number;
  /**
   * Early end (D-081): after this much quiet the words so far are sent to be checked — while listening goes on. It
   * adapts to how the person speaks: `earlyBaseMs` + `earlyGapFactor` × their usual gap between words (75th
   * percentile of the gaps heard so far), kept between `earlyMinMs` and `earlyMaxMs`.
   */
  earlyMinMs: number;
  earlyMaxMs: number;
  earlyBaseMs: number;
  earlyGapFactor: number;
  /**
   * Quiet after the last word before a command found complete is acted on (D-081): the words are sent earlier (at
   * `earlyMs`) so recognition runs during this wait; anyone who goes on within it is never cut off.
   */
  confirmQuietMs: number;
}

/** Defaults (D-080): natural pauses of 2–5 s never end a command; 6 s of quiet after speech does. */
export const ENDPOINT_DEFAULTS: EndpointConfig = {
  calibrationMs: 300,
  speechFactor: 3,
  minSpeechLevel: 0.015,
  silenceFactor: 1.8,
  minSpeechMs: 250,
  pauseNoticeMs: 1500,
  endOfSpeechMs: 6000,
  noSpeechTimeoutMs: 12000,
  maxRecordingMs: 28000,
  keepBeforeMs: 400,
  keepAfterMs: 700,
  joinGapMs: 500,
  earlyMinMs: 700,
  earlyMaxMs: 1400,
  earlyBaseMs: 550,
  earlyGapFactor: 1.5,
  confirmQuietMs: 1200,
};

export type ListenState = "waiting" | "speaking" | "paused";
export type EndDecision = "end_of_speech" | "no_speech" | "max_duration";

export interface EndpointStatus {
  state: ListenState;
  /** Quiet so far in the current pause (0 while speaking or before speech). */
  pauseMs: number;
  /** True once real speech (not a click) was heard. */
  heardSpeech: boolean;
  /** Set once: why listening should stop now. */
  decision: EndDecision | null;
  /** Milliseconds left before a pause ends the sentence (null when not paused). */
  endsInMs: number | null;
  noiseLevel: number;
  /** Words not yet sent are followed by enough quiet to check whether the command is complete (D-081). */
  segmentReady: boolean;
  /** Speech was heard after the last part was sent (the person went on). */
  speechSinceCut: boolean;
  /** The current early-end threshold (ms of quiet), adapted to this speaker. */
  earlyMs: number;
}

export class Endpointer {
  readonly config: EndpointConfig;
  private noise: number | null = null;
  private calibration: number[] = [];
  private speechMs = 0;
  private run = 0;
  private firstSpeechAt: number | null = null;
  private lastSpeechAt: number | null = null;
  private lastLoudAt = -Infinity;
  /** Stretches of speech (start, last speech) in order, for sending the sentence without its long pauses. */
  private spans: { startMs: number; endMs: number }[] = [];
  private speaking = false;
  /** Time of the last reading (ms on the recording's clock). */
  lastAt = 0;
  private decided: EndDecision | null = null;
  /** Gaps between stretches of speech that the person then continued after: their speaking rhythm. */
  private gaps: number[] = [];
  /** Spans before this index were already sent (cut); speech in later spans is not. */
  private cutIndex = 0;
  private segmentSpeechMs = 0;
  /** End of the audio already sent: the next part starts after it, so no audio is ever sent twice. */
  private sentUntilMs = 0;

  constructor(config: Partial<EndpointConfig> = {}) {
    this.config = { ...ENDPOINT_DEFAULTS, ...config };
  }

  private thresholds() {
    const noise = this.noise ?? 0.004;
    const speech = Math.max(this.config.minSpeechLevel, noise * this.config.speechFactor);
    const silence = Math.min(speech * 0.8, Math.max(noise * this.config.silenceFactor, this.config.minSpeechLevel * 0.5));
    return { speech, silence };
  }

  /** One loudness reading at `atMs` on the recording's clock. */
  push(level: number, atMs: number): EndpointStatus {
    const step = Math.max(0, atMs - this.lastAt);
    this.lastAt = atMs;
    const c = this.config;
    if (this.decided) return this.status(atMs);

    // Learn the noise level: the quieter readings of the first stretch, then follow it slowly while nobody speaks.
    if (atMs <= c.calibrationMs) {
      this.calibration.push(level);
      const sorted = [...this.calibration].sort((a, b) => a - b);
      this.noise = Math.min(sorted[Math.floor(sorted.length * 0.3)], 0.05);
    } else if (!this.speaking && this.noise !== null && level < this.thresholds().speech) {
      this.noise = level < this.noise ? this.noise * 0.7 + level * 0.3 : this.noise * 0.99 + level * 0.01;
    }

    const { speech, silence } = this.thresholds();
    if (level >= speech) {
      this.run += step;
      this.lastLoudAt = atMs;
      // Two readings in a row (≈ 170 ms) before it counts: a click or a tap on the phone is not speech.
      if (this.run >= Math.min(150, c.minSpeechMs)) {
        if (!this.speaking) {
          const start = atMs - this.run;
          const last = this.spans[this.spans.length - 1];
          // The person went on after a gap shorter than the current early threshold: their rhythm between words.
          // A longer gap was a thinking pause, not rhythm, and must not make the next end slower.
          if (last && start - last.endMs < this.earlyMs() * 1.3) this.gaps.push(Math.max(0, start - last.endMs));
          // A new stretch after a pause; a short gap continues the previous one (never one that was already sent).
          if (last && this.spans.length > this.cutIndex && start - last.endMs <= c.joinGapMs) last.endMs = atMs;
          else this.spans.push({ startMs: start, endMs: atMs });
        }
        this.speaking = true;
        this.speechMs += step;
        this.segmentSpeechMs += step;
        this.firstSpeechAt ??= atMs - this.run;
        this.lastSpeechAt = atMs;
        this.spans[this.spans.length - 1].endMs = atMs;
      }
    } else {
      this.run = 0;
      // Between the two levels: the same word trailing off — for a moment only, so a steady hum never holds it open.
      if (level >= silence && this.speaking && atMs - this.lastLoudAt < 600) {
        this.lastSpeechAt = atMs;
        this.spans[this.spans.length - 1].endMs = atMs;
      } else this.speaking = false;
    }

    const heard = this.speechMs >= c.minSpeechMs;
    if (atMs >= c.maxRecordingMs) this.decided = heard ? "max_duration" : "no_speech";
    else if (heard && !this.speaking && this.lastSpeechAt !== null && atMs - this.lastSpeechAt >= c.endOfSpeechMs) this.decided = "end_of_speech";
    else if (!heard && atMs >= c.noSpeechTimeoutMs) this.decided = "no_speech";
    return this.status(atMs);
  }

  private status(atMs: number): EndpointStatus {
    const heard = this.speechMs >= this.config.minSpeechMs;
    const pauseMs = heard && !this.speaking && this.lastSpeechAt !== null ? atMs - this.lastSpeechAt : 0;
    const state: ListenState = !heard ? (this.speaking ? "speaking" : "waiting") : this.speaking ? "speaking" : "paused";
    const earlyMs = this.earlyMs();
    const unsent = this.spans.length > this.cutIndex && this.segmentSpeechMs >= this.config.minSpeechMs;
    return {
      state,
      pauseMs,
      heardSpeech: heard,
      decision: this.decided,
      endsInMs: state === "paused" ? Math.max(0, this.config.endOfSpeechMs - pauseMs) : null,
      noiseLevel: this.noise ?? 0,
      segmentReady: unsent && state === "paused" && pauseMs >= earlyMs,
      speechSinceCut: this.cutIndex > 0 && this.spans.length > this.cutIndex,
      earlyMs,
    };
  }

  /** Quiet that may mean "finished", adapted to this speaker's usual gap between words (D-081). */
  private earlyMs(): number {
    const c = this.config;
    if (this.gaps.length === 0) return c.earlyMinMs;
    const sorted = [...this.gaps].sort((a, b) => a - b);
    const p75 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
    return Math.round(Math.min(c.earlyMaxMs, Math.max(c.earlyMinMs, c.earlyBaseMs + c.earlyGapFactor * p75)));
  }

  /** The parts of `spans` from `from` on, with a little audio around each, joined gaps shortened. */
  private partsOf(spans: { startMs: number; endMs: number }[]): { startMs: number; endMs: number }[] {
    const c = this.config;
    const half = c.joinGapMs / 2;
    const out: { startMs: number; endMs: number }[] = [];
    spans.forEach((sp, i) => {
      const startMs = Math.max(this.sentUntilMs, sp.startMs - (i === 0 ? c.keepBeforeMs : half));
      const endMs = sp.endMs + (i === spans.length - 1 ? c.keepAfterMs : half);
      const prev = out[out.length - 1];
      if (prev && startMs <= prev.endMs) prev.endMs = endMs;
      else out.push({ startMs, endMs });
    });
    return out;
  }

  /**
   * Marks the words not yet sent as sent and returns their audio parts (D-081): the voice screen sends them to be
   * transcribed and checked while it keeps listening. Null when there is nothing (or only a click) to send.
   */
  cutSegment(): { startMs: number; endMs: number }[] | null {
    const parts = this.remainingParts();
    if (!parts) return null;
    this.cutIndex = this.spans.length;
    this.segmentSpeechMs = 0;
    this.sentUntilMs = parts[parts.length - 1].endMs;
    return parts;
  }

  /** The audio parts of the words not yet sent, or null. */
  remainingParts(): { startMs: number; endMs: number }[] | null {
    if (this.spans.length <= this.cutIndex || this.segmentSpeechMs < this.config.minSpeechMs) return null;
    return this.partsOf(this.spans.slice(this.cutIndex));
  }

  /** The state as of the last reading, without a new one. */
  current(): EndpointStatus {
    return this.status(this.lastAt);
  }

  /** Speech was heard after the last part was sent: the person went on (D-081). */
  get speechSinceCut(): boolean {
    return this.spans.length > this.cutIndex && this.cutIndex > 0;
  }

  /** Why listening was stopped by this detector, if it decided so (null after a manual stop). */
  get decision(): EndDecision | null {
    return this.decided;
  }

  /** The part of the recording to send: from just before the first speech to just after the last. Null if none. */
  speechRange(): { startMs: number; endMs: number } | null {
    if (this.firstSpeechAt === null || this.lastSpeechAt === null || this.speechMs < this.config.minSpeechMs) return null;
    return { startMs: Math.max(0, this.firstSpeechAt - this.config.keepBeforeMs), endMs: this.lastSpeechAt + this.config.keepAfterMs };
  }

  /**
   * The parts of the recording to send, in order: each stretch of speech with a little audio around it, so that joined
   * together the sentence keeps short natural gaps (about `keepAfterMs` + `keepBeforeMs`) instead of the long pauses —
   * speech recognition drops or garbles words around long silences (live test 2026-11-05). Null if no speech.
   */
  speechSegments(): { startMs: number; endMs: number }[] | null {
    if (!this.speechRange() || this.spans.length === 0) return null;
    return this.partsOf(this.spans);
  }
}
