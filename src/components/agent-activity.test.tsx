// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ProgressEvent } from "@/domain/progress-events";
import { AgentActivity } from "./agent-activity";

afterEach(cleanup);
let t = 0;
const ev = (kind: ProgressEvent["kind"], extra: Record<string, unknown> = {}) => ({ id: `e${++t}`, kind, at: new Date(Date.UTC(2026, 10, 15, 6, 27, t)).toISOString(), ...extra }) as ProgressEvent;

describe("<AgentActivity> on the Retailer page (2026-11-15)", () => {
  it("lists each agent with the backend's facts and the job it follows", () => {
    render(
      <AgentActivity
        jobId="81066704-2f7b-4733-b660-04bc0fc886a0"
        events={[
          ev("received"),
          ev("reading_started", { reader: "primary", retry: false }),
          ev("fallback_started", { reason: "busy" }),
          ev("reading_started", { reader: "fallback", retry: false }),
          ev("document_read", { reader: "fallback", sections: 1, lines: 3, found: { retailers: ["Sharma General Store"], products: ["Parle-G Biscuits 10 packet", "Tata Salt 5 packet", "Maggi Noodles 12 packet"] } }),
          ev("checks_started", { sections: 1 }),
        ]}
      />,
    );
    const region = screen.getByRole("region", { name: "What the agents are doing" });
    expect(region.textContent).toContain("Document reader (done): Cloud Vision (fallback): read 1 retailer section, 3 lines — Gemini busy");
    expect(region.textContent).toContain("Retailer identification (working): Sharma General Store");
    expect(region.textContent).toContain("Product recognition (working): Parle-G Biscuits 10 packet, Tata Salt 5 packet and Maggi Noodles 12 packet");
    expect(region.textContent).not.toContain("Saving for your review"); // the save has no event yet: not listed
    expect(region.textContent).toContain("Job 81066704");
  });

  it("nothing before the first event", () => {
    const { container } = render(<AgentActivity events={[]} />);
    expect(container.textContent).toBe("");
  });
});
