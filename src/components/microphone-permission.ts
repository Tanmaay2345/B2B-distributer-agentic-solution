"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Whether this site may use the microphone (D-092), read from the browser and never assumed. This is separate from
 * recording: the request here opens no recording and keeps no audio. The screen starts recording after a yes (D-094). `checking` lasts only until the browser has
 * answered, so the button never says "Listening" to someone who has not allowed it.
 */
export type MicPermission = "checking" | "prompt" | "granted" | "denied" | "unavailable";
export type KnownMicPermission = Exclude<MicPermission, "checking">;

export interface MicrophoneAccess {
  /** An answer already known, so there is nothing to wait for (tests). The browser's is always asynchronous. */
  known?: KnownMicPermission;
  /** The browser's current answer; never shows a permission prompt. */
  current(): Promise<KnownMicPermission>;
  /** Calls back when the permission or the devices change; returns how to stop. */
  subscribe(onChange: () => void): () => void;
  /** Shows the browser's own prompt. Resolves when allowed; rejects with the browser's error. Opens no recording. */
  request(): Promise<void>;
  /**
   * The browser's answer to a request already made by the click that opened this panel (D-106), if one is waiting:
   * resolves when allowed, rejects with the browser's error. Asked once; the microphone it opened goes to the recorder.
   */
  opened?(): Promise<void> | null;
  /** Which click request this panel was opened with, taken when it mounts, so it lets go of that one only. */
  claim?(): unknown;
  /** Lets go of the microphone opened by that click (`claimed`), if it will not be recorded from. */
  release?(claimed?: unknown): void;
}

const hasMicrophoneApi = () => typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

/** The recorder's own settings, so the microphone opened by a click is the one it records from. */
export const RECORDING_CONSTRAINTS: MediaStreamConstraints = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } };
/** A microphone opened by a click and never recorded from is closed after this long, so it cannot stay on. */
const HANDOVER_MS = 20000;

/**
 * A microphone opened inside a click (D-106). The browser shows its own prompt for a request the person's click made, not
 * one an effect makes seconds later, after the voice status has loaded; Chrome then shows only a quiet icon in the address
 * bar, and other browsers may refuse. So the click that opens the assistant asks at once, and the recorder takes the
 * stream it got instead of asking again. A stream that is not taken is stopped.
 */
type Handover = { stream: Promise<MediaStream>; read: boolean; timer: ReturnType<typeof setTimeout> | null };
let handover: Handover | null = null;

const stopStream = (s: MediaStream) => s.getTracks().forEach((t) => t.stop());

/** Called directly in a click handler: asks the browser for the microphone now. A second click while it asks does nothing. */
export function openMicrophoneFromClick(): void {
  if (handover) return; // already asking, or waiting to be recorded from
  if (!hasMicrophoneApi()) return; // the panel says the browser cannot record
  const entry: Handover = { stream: navigator.mediaDevices.getUserMedia(RECORDING_CONSTRAINTS), read: false, timer: null };
  handover = entry;
  entry.stream.then(
    () => {
      if (handover === entry) entry.timer = setTimeout(() => dropOpenedMicrophone(), HANDOVER_MS);
    },
    () => {}, // refused or failed: the panel reads the reason once through `openedMicrophone`
  );
}

/** The click's request, for the panel to wait on, once; null when there is none. A refusal is cleared once read. */
export function openedMicrophone(): Promise<void> | null {
  const entry = handover;
  if (!entry || entry.read) return null;
  entry.read = true;
  return entry.stream.then(
    () => undefined,
    (error) => {
      if (handover === entry) handover = null;
      throw error;
    },
  );
}

/**
 * For the recorder: the stream opened by the click, once, resolving to null if it is no longer live (it then asks
 * itself). Null at once when there is none, so a recorder with nothing handed over asks the browser with nothing awaited.
 */
export function takeOpenedMicrophone(): Promise<MediaStream | null> | null {
  const entry = handover;
  if (!entry) return null;
  handover = null;
  if (entry.timer) clearTimeout(entry.timer);
  return entry.stream.then(
    (stream) => (stream.getAudioTracks().every((t) => t.readyState === "ended") ? null : stream),
    () => null,
  );
}

/** The click request now waiting, as a token: a panel lets go of the one it was opened with, never a newer one. */
export function claimOpenedMicrophone(): unknown {
  return handover;
}

/**
 * Closes a microphone opened by a click that will not be recorded from (the panel closed, voice is off, time ran out).
 * With `claimed`, only if that is still the request waiting: a panel closed a moment ago never drops a newer click's.
 */
export function dropOpenedMicrophone(claimed?: unknown): void {
  const entry = handover;
  if (!entry || (claimed !== undefined && claimed !== entry)) return;
  handover = null;
  if (entry.timer) clearTimeout(entry.timer);
  entry.stream.then(stopStream, () => {});
}

/** Browsers that cannot query the permission do name devices once it is allowed, so the answer is still the browser's. */
async function fromDevices(): Promise<KnownMicPermission> {
  const devices = await navigator.mediaDevices.enumerateDevices?.().catch(() => []);
  return devices?.some((d) => d.kind === "audioinput" && d.label) ? "granted" : "prompt";
}

// Async, so a browser with no Permissions API answers with a rejection both callers handle, not an error while rendering.
const queryPermission = async () => navigator.permissions.query({ name: "microphone" as PermissionName });

export const browserMicrophone: MicrophoneAccess = {
  async current() {
    if (!hasMicrophoneApi()) return "unavailable";
    try {
      const { state } = await queryPermission();
      return state === "granted" ? "granted" : state === "denied" ? "denied" : "prompt";
    } catch {
      return fromDevices();
    }
  },
  subscribe(onChange) {
    if (!hasMicrophoneApi()) return () => {};
    let stopped = false;
    let status: PermissionStatus | null = null;
    queryPermission().then(
      (s) => {
        if (stopped) return;
        status = s;
        s.addEventListener("change", onChange);
      },
      () => {}, // no query in this browser: the answer is read again when asked for
    );
    navigator.mediaDevices.addEventListener?.("devicechange", onChange);
    return () => {
      stopped = true;
      status?.removeEventListener("change", onChange);
      navigator.mediaDevices.removeEventListener?.("devicechange", onChange);
    };
  },
  async request() {
    // No microphone API at all (an old browser, or a page that is not secure) is not the same as no microphone (D-106).
    if (!hasMicrophoneApi()) throw Object.assign(new Error("No microphone API"), { name: "NotSupportedError" });
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop()); // the answer is all that was wanted: nothing is recorded
  },
  opened: openedMicrophone,
  claim: claimOpenedMicrophone,
  release: dropOpenedMicrophone,
};

const UNAVAILABLE = new Set(["NotFoundError", "OverconstrainedError", "NotSupportedError"]);

/**
 * Why the browser refused the microphone (D-107), so the person is told what they can do. Browsers give one error name,
 * `NotAllowedError`, for all three, and no way to show the prompt again once a site is blocked:
 * - `system`: the computer has turned the microphone off for the browser (Chrome: "Permission denied by system"), or the
 *   site is allowed and was still refused; the browser's site settings cannot fix it.
 * - `dismissed`: the prompt was closed without an answer, or Chrome stopped asking after it was closed several times;
 *   the site is not blocked ("Ask"), so Try again asks again, and Reset permission clears the automatic block.
 * - `blocked`: the site is blocked in the browser's settings, or Block was chosen.
 */
export type MicRefusal = "blocked" | "dismissed" | "system";
export function micRefusal(error: unknown, state: KnownMicPermission | "unknown"): MicRefusal {
  const message = String((error as { message?: unknown })?.message ?? "").toLowerCase();
  if (/\bsystem\b/.test(message) || state === "granted") return "system";
  if (/dismiss/.test(message) || state === "prompt") return "dismissed";
  return "blocked";
}

export function useMicrophonePermission(access: MicrophoneAccess = browserMicrophone) {
  const [state, setState] = useState<MicPermission>(access.known ?? "checking");
  const asking = useRef(false);

  const refresh = useCallback(async () => {
    const next = await access.current();
    setState(next);
    return next;
  }, [access]);

  useEffect(() => {
    void refresh();
    return access.subscribe(() => void refresh());
  }, [access, refresh]);

  /**
   * Shows the browser's prompt once; a second click while it is open does nothing. Returns the browser's error, if any.
   * `answer` is a request the opening click already made (D-106): it is waited on instead of asking a second time.
   */
  const request = useCallback(async (answer?: Promise<void>): Promise<unknown> => {
    if (asking.current) return null;
    asking.current = true;
    try {
      await (answer ?? access.request());
      setState("granted");
      return null;
    } catch (error) {
      if (UNAVAILABLE.has((error as { name?: string })?.name ?? "")) setState("unavailable");
      else await refresh();
      return error;
    } finally {
      asking.current = false;
    }
  }, [access, refresh]);

  return { state, request, refresh };
}
