// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorNote } from "./assistant";

afterEach(cleanup);

/** D-063: signed-out visitors see the screen with an inline sign-in panel, not an error or a redirect. */
describe("signed-out data areas", () => {
  it("an UNAUTHENTICATED answer shows a sign-in panel that returns to this page", () => {
    window.history.replaceState(null, "", "/orders?retailer=Raju");
    render(<ErrorNote error={{ code: "UNAUTHENTICATED", message: "Sign in to continue." }} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/Sign in to see your documents/);
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(`/login?next=${encodeURIComponent("/orders?retailer=Raju")}`);
  });

  it("other errors are still shown as errors", () => {
    render(<ErrorNote error={{ code: "FORBIDDEN", message: "Not allowed." }} />);
    expect(screen.getByRole("alert").textContent).toContain("Not allowed.");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });
});

describe("signed-out API answers", () => {
  it("a 401 is reported to the screen, never turned into a page change", async () => {
    const { api } = await import("./api");
    window.history.replaceState(null, "", "/documents");
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } }), { status: 401 })) as typeof fetch;
    try {
      await expect(api("/api/batches")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      expect(window.location.pathname).toBe("/documents");
    } finally {
      globalThis.fetch = original;
    }
  });
});
