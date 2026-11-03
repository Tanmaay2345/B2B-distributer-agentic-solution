// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Proposal } from "@/domain/actions";
import { ProposalCard, transcriptLabel } from "./assistant";

/**
 * D-071: a typed command is shown as typed and a spoken one as what speech recognition heard, so a typed change can
 * never pass for a voice test (Production test 2026-11-03: a typed change appeared while a voice test was expected).
 */
afterEach(cleanup);
const proposal = (via: Proposal["via"]) =>
  ({
    id: "p1",
    via,
    transcript: "change colgate quantity to 30 for raju general store",
    preview: { summary: "", question: 'Change the quantity of "Colgate 100g" for Raju General Store from "24" to "30"?', confirmLabel: "Apply change", changes: [] },
    reasons: [],
    valueCheck: null,
    expiresAt: "2026-11-03T16:00:00Z",
  }) as unknown as Proposal;

describe("typed versus spoken", () => {
  it("labels", () => {
    expect(transcriptLabel(true)).toBe("Spoken — heard as:");
    expect(transcriptLabel(false)).toBe("Typed:");
  });
  it("a voice proposal says what was heard; a typed one says it was typed", () => {
    render(<ProposalCard proposal={proposal("voice")} busy={false} onDecide={() => {}} />);
    expect(screen.getByText(/^Spoken — heard as:/)).toBeTruthy();
    cleanup();
    render(<ProposalCard proposal={proposal("text_command")} busy={false} onDecide={() => {}} />);
    expect(screen.getByText(/^Typed:/)).toBeTruthy();
    expect(screen.queryByText(/heard as/)).toBeNull();
  });
});
