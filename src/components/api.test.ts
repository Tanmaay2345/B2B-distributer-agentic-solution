import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, postForm } from "./api";

/** The API client's answer handling: envelope, errors and the request time limit. */

afterEach(() => vi.unstubAllGlobals());

/** A server that never answers (until the request is aborted). */
const silentServer = () =>
  vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  }));

const err = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected an error");
};

describe("api client", () => {
  it("returns data from the { ok, data } envelope", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { n: 1 } }))));
    expect(await api("/api/x")).toEqual({ n: 1 });
  });

  it("turns an error envelope into ApiError with the server's code and message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: { code: "STALE_REVISION", message: "Reload." } }), { status: 409 })));
    const e = await err(api("/api/x"));
    expect([e.code, e.message]).toEqual(["STALE_REVISION", "Reload."]);
  });

  it("a platform 413 without this app's answer (Vercel's body limit) gets the clear size message (D-057)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Request Entity Too Large</html>", { status: 413 })));
    const e = await err(api("/api/batches"));
    expect(e.code).toBe("FILE_TOO_LARGE");
    expect(e.message).toMatch(/limit is 4 MB per document.*Nothing was uploaded\./);
    // The upload path (XMLHttpRequest, for progress) answers the same way.
    class FakeXhr {
      status = 413;
      responseText = "Request Entity Too Large";
      upload = {};
      onload: (() => void) | null = null;
      open() {}
      send() {
        this.onload?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const u = await err(postForm("/api/batches", new FormData()));
    expect([u.code, u.message]).toEqual(["FILE_TOO_LARGE", e.message]);
  });

  it("gives up after the time limit with NETWORK (the request may have been saved)", async () => {
    const fetch = silentServer();
    vi.stubGlobal("fetch", fetch);
    const e = await err(api("/api/x", undefined, 20));
    expect(e).toBeInstanceOf(ApiError);
    expect([e.code, e.message]).toEqual(["NETWORK", "The server did not answer in time."]);
    expect((fetch.mock.calls[0][1] as RequestInit).signal!.aborted).toBe(true);
  });

  it("an unreachable server is NETWORK too, without waiting for the limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    const e = await err(api("/api/x"));
    expect([e.code, e.message]).toEqual(["NETWORK", "Cannot reach the server. Check your connection and retry."]);
  });
});
