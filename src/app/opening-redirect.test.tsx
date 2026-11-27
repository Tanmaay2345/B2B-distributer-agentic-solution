import { beforeEach, describe, expect, it, vi } from "vitest";

/** D-145: `/` opens the Documents dashboard on the server; Upload Doc stays at `/?upload=1` and `/?doc=`. */
const redirect = vi.fn((to: string) => {
  throw Object.assign(new Error("NEXT_REDIRECT"), { to });
});
vi.mock("next/navigation", () => ({ redirect: (to: string) => redirect(to), useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("@/components/upload-page", () => ({ UploadPage: (p: { doc: string | null }) => ({ type: "UploadPage", props: p }) }));

const { default: HomePage } = await import("./page");
const open = (params: Record<string, string | undefined>) => HomePage({ searchParams: Promise.resolve(params) });

describe("opening the app (D-145)", () => {
  beforeEach(() => {
    redirect.mockClear();
  });

  it("plain / goes straight to the Documents dashboard, decided on the server", async () => {
    await expect(open({})).rejects.toMatchObject({ to: "/documents" });
    expect(redirect).toHaveBeenCalledWith("/documents");
  });

  it("an empty ?doc= still opens the dashboard", async () => {
    await expect(open({ doc: "" })).rejects.toMatchObject({ to: "/documents" });
  });

  it("Upload Doc (?upload=1) stays on / and shows the upload area", async () => {
    const page = (await open({ upload: "1" })) as unknown as { props: { doc: string | null } };
    expect(redirect).not.toHaveBeenCalled();
    expect(page.props.doc).toBeNull();
  });

  it("a tracked upload (?doc=) stays on / with its document", async () => {
    const page = (await open({ doc: "b-123" })) as unknown as { props: { doc: string | null } };
    expect(redirect).not.toHaveBeenCalled();
    expect(page.props.doc).toBe("b-123");
  });
});

describe("D-158: the Upload section opened by a voice request", () => {
  it("passes a well-formed request id on, and ignores anything else", async () => {
    const page = (await open({ upload: "1", voice: "ua-0123456789abcdef0123456789abcdef" })) as unknown as { props: { voice: string | null } };
    expect(page.props.voice).toBe("ua-0123456789abcdef0123456789abcdef");
    const bad = (await open({ upload: "1", voice: "<script>" })) as unknown as { props: { voice: string | null } };
    expect(bad.props.voice).toBeNull();
  });
});
