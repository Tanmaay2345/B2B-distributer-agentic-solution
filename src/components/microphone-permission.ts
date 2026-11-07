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
}

const hasMicrophoneApi = () => typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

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
    if (!hasMicrophoneApi()) throw Object.assign(new Error("No microphone API"), { name: "NotFoundError" });
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop()); // the answer is all that was wanted: nothing is recorded
  },
};

const UNAVAILABLE = new Set(["NotFoundError", "OverconstrainedError"]);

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

  /** Shows the browser's prompt once; a second click while it is open does nothing. Returns the browser's error, if any. */
  const request = useCallback(async (): Promise<unknown> => {
    if (asking.current) return null;
    asking.current = true;
    try {
      await access.request();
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
