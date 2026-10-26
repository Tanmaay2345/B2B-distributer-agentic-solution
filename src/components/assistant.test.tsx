// @vitest-environment jsdom
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/domain/actions";
import type { ExtractionOutput } from "@/domain/extraction";
import { JsonFileRepository, LocalDocumentStorage } from "@/server/adapters/local";
import { FixtureExtractor } from "@/server/extractors/fixture";
import { BatchService } from "@/server/service";
import { RuleBasedInterpreter } from "@/server/voice/offline";
import { ApiError } from "./api";
import { CommandAssistant, WaitingProposals } from "./assistant";

/**
 * The assistant UI wired to the real service (offline rule interpreter, fixture
 * extractor, temp JSON store) — so these tests check what is actually stored, not a mock.
 */

const f = (status: "present" | "missing", value: string | null = null) => ({ status, value, raw: value });
const row = (name: string, qty: string, unit = "pkt") => ({ product_name: f("present", name), quantity: f("present", qty), unit: f("present", unit), selling_rate: f("missing"), discount_or_scheme: f("missing") });
const SLIP: ExtractionOutput = {
  is_sales_document: true,
  retailer_groups: [
    { retailer_name: f("present", "Sharma General Store"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "6"), row("Maggi 70g", "10", "box")] },
    { retailer_name: f("present", "Gupta Kirana"), delivery_date_or_instructions: f("missing"), rows: [row("Fortune Oil 1L", "3")] },
  ],
  unassigned_rows: [],
  document_notes: [],
};
const ACTOR = { userId: "anita", orgId: "org-a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

let dir: string;
let svc: ReturnType<BatchService["forActor"]>;
let batchId: string;
let clock: Date;

/** A fresh service over the same stored files (what a page reload after a restart sees). */
function startService() {
  const core = new BatchService({
    storage: new LocalDocumentStorage(path.join(dir, "docs")),
    repo: new JsonFileRepository(path.join(dir, "db.json")),
    extractor: new FixtureExtractor(SLIP),
    interpreter: new RuleBasedInterpreter(),
    now: () => clock,
  });
  svc = core.forActor(ACTOR);
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "assistant-ui-"));
  clock = new Date("2026-10-22T09:00:00.000Z");
  startService();
  batchId = (await svc.upload({ bytes: PNG, originalName: "slip.png" })).id;
  await svc.runExtraction(batchId);
});
afterEach(async () => {
  cleanup();
  await rm(dir, { recursive: true, force: true });
});

/** Same error shape the browser sees (ApiError: code + message). */
const asApi = async <T,>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (e) {
    const err = e as { code?: string; message: string };
    throw new ApiError(err.code ?? "INTERNAL", err.message);
  }
};

function setup(overrides: { decide?: (p: Proposal, c: boolean, confirmedValue?: string) => Promise<void> } = {}) {
  const onPendingChange = vi.fn();
  const decide = overrides.decide ?? (async (p: Proposal, confirm: boolean, confirmedValue?: string) => {
    await asApi(confirm ? svc.confirmProposal(batchId, p.id, { confirmedValue }) : svc.rejectProposal(batchId, p.id));
  });
  render(<CommandAssistant disabled={false} send={(text) => asApi(svc.interpretCommand(batchId, { text }))} decide={decide} onPendingChange={onPendingChange} />);
  return { user: userEvent.setup(), onPendingChange };
}

const maggiQty = async () => {
  const { batch } = await svc.view(batchId);
  return batch.review!.rows.find((r) => r.productName.value === "Maggi 70g")!.quantity.value;
};

async function type(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByLabelText("Instruction for the assistant"), text);
  await user.click(screen.getByRole("button", { name: "Propose change" }));
}

describe("assistant commands (typed, offline interpreter)", () => {
  it("shows a proposal with before/after and changes nothing until confirmed", async () => {
    const { user, onPendingChange } = setup();
    const before = (await svc.view(batchId)).batch.revision;
    await type(user, "change the Maggi quantity for Sharma General Store to 12");

    const card = await screen.findByRole("region", { name: "Proposed change" });
    expect(card.textContent).toContain("You asked: “change the Maggi quantity for Sharma General Store to 12”");
    expect(card.textContent).toMatch(/10.*12/s);
    expect(card.textContent).toContain("Nothing has changed yet");
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    expect(await maggiQty()).toBe(10);
    expect((await svc.view(batchId)).batch.revision).toBe(before);

    await user.click(screen.getByRole("button", { name: "Apply change" }));
    expect((await screen.findByRole("status")).textContent).toContain("Applied");
    expect(await maggiQty()).toBe(12);
    expect(screen.queryByRole("region", { name: "Proposed change" })).toBeNull();
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    const audit = await svc.audit(batchId);
    expect(audit.find((e) => e.action === "set_row_field")?.actor).toEqual({ userId: "anita", via: "text_command" });
  });

  it("“Don't apply” rejects the proposal on the server and leaves the data unchanged", async () => {
    const { user } = setup();
    await type(user, "change the Maggi quantity for Sharma General Store to 12");
    await screen.findByRole("region", { name: "Proposed change" });
    await user.click(screen.getByRole("button", { name: "Don't apply" }));
    expect((await screen.findByRole("status")).textContent).toContain("Nothing was changed");
    expect(await maggiQty()).toBe(10);
    expect((await svc.audit(batchId)).some((e) => e.action === "proposal_rejected")).toBe(true);
  });

  it("asks for clarification when a name matches several lines, without changing anything", async () => {
    const { user } = setup();
    await type(user, "change the Fortune Oil quantity to 9");
    const note = await screen.findByRole("status");
    expect(note.textContent).toContain("matches more than one product");
    expect(note.textContent).toContain("Fortune Oil 1L — Sharma General Store");
    expect(note.textContent).toContain("Fortune Oil 1L — Gupta Kirana");
    expect(screen.queryByRole("region", { name: "Proposed change" })).toBeNull();
    expect((await svc.view(batchId)).batch.revision).toBe(1);
  });

  it("says when it does not understand, and never guesses", async () => {
    const { user } = setup();
    await type(user, "make everything cheaper");
    expect((await screen.findByRole("status")).textContent).toContain("could not understand");
    expect((await svc.view(batchId)).batch.revision).toBe(1);
  });

  it("shows a validation error with a recovery hint for an invalid value", async () => {
    const { user } = setup();
    await type(user, "change the Maggi quantity for Sharma General Store to 0");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("greater than zero");
    expect(alert.textContent).toContain("Nothing was changed");
  });

  it("refuses a proposal that became stale and removes it, leaving the newer value", async () => {
    const { user } = setup();
    await type(user, "change the Maggi quantity for Sharma General Store to 12");
    await screen.findByRole("region", { name: "Proposed change" });
    // Someone edits the document in the meantime.
    const { batch } = await svc.view(batchId);
    const maggi = batch.review!.rows.find((r) => r.productName.value === "Maggi 70g")!;
    await svc.edit(batchId, { op: "set_row_field", rowId: maggi.id, field: "quantity", status: "present", value: "15" }, batch.revision);

    await user.click(screen.getByRole("button", { name: "Apply change" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Type the command again");
    expect(screen.queryByRole("region", { name: "Proposed change" })).toBeNull();
    expect(await maggiQty()).toBe(15);
  });

  it("keeps the proposal open after a network error so the decision can be retried", async () => {
    let fail = true;
    const { user } = setup({
      decide: async (p, confirm, confirmedValue) => {
        if (fail) {
          fail = false;
          throw new ApiError("NETWORK", "Cannot reach the server.");
        }
        await asApi(confirm ? svc.confirmProposal(batchId, p.id, { confirmedValue }) : svc.rejectProposal(batchId, p.id));
      },
    });
    await type(user, "change the Maggi quantity for Sharma General Store to 12");
    await screen.findByRole("region", { name: "Proposed change" });
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    expect((await screen.findByRole("alert")).textContent).toContain("may or may not have been saved");
    expect(screen.getByRole("region", { name: "Proposed change" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    expect((await screen.findByRole("status")).textContent).toContain("Applied");
    expect(await maggiQty()).toBe(12);
  });

  it("resends a command whose answer was lost with the same requestId, so the server makes one proposal", async () => {
    const ids: string[] = [];
    let drop = true;
    const send = async (text: string, requestId: string) => {
      ids.push(requestId);
      const outcome = await asApi(svc.interpretCommand(batchId, { text, requestId }));
      if (drop) {
        drop = false;
        throw new ApiError("NETWORK", "Cannot reach the server. Check your connection and retry."); // processed, answer lost
      }
      return outcome;
    };
    render(<CommandAssistant disabled={false} send={send} decide={async () => {}} />);
    const user = userEvent.setup();
    await type(user, "set Maggi quantity for Sharma Store to 15");
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Propose change" }));
    await screen.findByRole("region", { name: "Proposed change" });
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect((await svc.openProposals(batchId)).proposals).toHaveLength(1);
  });

  it("blocks a second command while a proposal awaits a decision", async () => {
    const { user } = setup();
    await type(user, "change the Maggi quantity for Sharma General Store to 12");
    await screen.findByRole("region", { name: "Proposed change" });
    expect((screen.getByLabelText("Instruction for the assistant") as HTMLInputElement).disabled).toBe(true);
  });
});

describe("restored proposals after a reload (OPEN-Q45)", () => {
  async function proposeThenReload() {
    const r = await svc.interpretCommand(batchId, { text: "change the Maggi quantity for Sharma General Store to 12" });
    if (r.status !== "proposal_created") throw new Error("expected a proposal");
    startService(); // the page and server start again; only stored data remains
    return r.proposal;
  }

  function renderWaiting(list: { proposals: Proposal[]; closed: Proposal[] }) {
    const decided: string[] = [];
    const onDecide = vi.fn(async (p: Proposal, confirm: boolean, confirmedValue?: string) => {
      await (confirm ? svc.confirmProposal(batchId, p.id, { confirmedValue }) : svc.rejectProposal(batchId, p.id));
      decided.push(confirm ? "applied" : "rejected");
    });
    render(<WaitingProposals proposals={list.proposals} closed={list.closed} busy={false} onDecide={onDecide} onDismissClosed={() => {}} />);
    return { decided, user: userEvent.setup() };
  }

  it("shows the restored proposal with its question and before/after values; Apply changes the data once", async () => {
    await proposeThenReload();
    const { decided, user } = renderWaiting(await svc.openProposals(batchId));
    const card = screen.getByRole("region", { name: /^Waiting change:/ });
    expect(card.textContent).toContain('Change the quantity of "Maggi 70g" for Sharma General Store from "10" to "12"?');
    expect(card.textContent).toContain("You asked:");
    expect(await maggiQty()).toBe(10);
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    await vi.waitFor(() => expect(decided).toEqual(["applied"]));
    expect(await maggiQty()).toBe(12);
    expect((await svc.openProposals(batchId)).proposals).toHaveLength(0);
  });

  it("Don't apply on a restored proposal discards it without changing data", async () => {
    await proposeThenReload();
    const { decided, user } = renderWaiting(await svc.openProposals(batchId));
    await user.click(screen.getByRole("button", { name: "Don't apply" }));
    await vi.waitFor(() => expect(decided).toEqual(["rejected"]));
    expect(await maggiQty()).toBe(10);
  });

  it("marks an expired proposal as not applied and offers no Apply button", async () => {
    await proposeThenReload();
    clock = new Date(clock.getTime() + 16 * 60 * 1000);
    renderWaiting(await svc.openProposals(batchId));
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/Not applied:.*it expired before it was decided\. Nothing was changed\./s);
  });

  it("marks a proposal made stale by a later edit as not applied", async () => {
    await proposeThenReload();
    const { batch } = await svc.view(batchId);
    await svc.edit(batchId, { op: "set_row_field", rowId: batch.review!.rows[0].id, field: "quantity", status: "present", value: "7" }, batch.revision);
    renderWaiting(await svc.openProposals(batchId));
    expect(screen.getByRole("status").textContent).toContain("the document changed after it was proposed");
    expect(await maggiQty()).toBe(10);
  });
});

describe("answering a clarification (OPEN-Q44)", () => {
  function setupClarify() {
    render(
      <CommandAssistant
        disabled={false}
        send={(text) => asApi(svc.interpretCommand(batchId, { text }))}
        decide={async (p, confirm, confirmedValue) => {
          await asApi(confirm ? svc.confirmProposal(batchId, p.id, { confirmedValue }) : svc.rejectProposal(batchId, p.id));
        }}
        resolveClarification={(cid, candidateId) => asApi(svc.resolveClarification(batchId, cid, candidateId))}
        cancelClarification={(cid) => asApi(svc.cancelClarification(batchId, cid))}
      />,
    );
    return userEvent.setup();
  }
  /** Fortune Oil quantity per retailer. */
  const oilQty = async () => {
    const review = (await svc.view(batchId)).batch.review!;
    const name = (groupId: string | null) => (review.groups.find((x) => x.id === groupId)!.retailerName.value === "Gupta Kirana" ? "gupta" : "sharma");
    return Object.fromEntries(review.rows.filter((r) => r.productName.value === "Fortune Oil 1L").map((r) => [name(r.groupId), r.quantity.value]));
  };

  it("shows what was understood and resumes it with the chosen line; nothing changes before Apply", async () => {
    const user = setupClarify();
    await type(user, "change the Fortune Oil quantity to 9");
    const note = await screen.findByRole("status");
    expect(note.textContent).toContain("I understood: Change the quantity of “Fortune Oil” to “9”");
    await user.click(screen.getByRole("button", { name: "Fortune Oil 1L — Gupta Kirana" }));
    const card = await screen.findByRole("region", { name: "Proposed change" });
    expect(card.textContent).toContain('Change the quantity of "Fortune Oil 1L" for Gupta Kirana from "3" to "9"?');
    expect(await oilQty()).toEqual({ sharma: 6, gupta: 3 });
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    await screen.findByText(/^Applied:/);
    expect(await oilQty()).toEqual({ sharma: 6, gupta: 9 });
  });

  it("Cancel drops the question on the server and changes nothing", async () => {
    const user = setupClarify();
    await type(user, "change the Fortune Oil quantity to 9");
    await screen.findByRole("group", { name: "Choose one" });
    await user.click(screen.getByRole("button", { name: "Cancel instruction" }));
    expect((await screen.findByText("Cancelled. Nothing was changed.")).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("group", { name: "Choose one" })).toBeNull();
    expect((await svc.audit(batchId)).some((e) => e.action === "clarification_cancelled")).toBe(true);
    expect(await oilQty()).toEqual({ sharma: 6, gupta: 3 });
  });

  it("an expired question is refused with a hint and no proposal is created", async () => {
    const user = setupClarify();
    await type(user, "change the Fortune Oil quantity to 9");
    await screen.findByRole("group", { name: "Choose one" });
    clock = new Date(clock.getTime() + 16 * 60 * 1000);
    await user.click(screen.getByRole("button", { name: "Fortune Oil 1L — Gupta Kirana" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Type the instruction again");
    expect(screen.queryByRole("region", { name: "Proposed change" })).toBeNull();
    expect((await svc.openProposals(batchId)).proposals).toHaveLength(0);
  });

  it("an answer after the document changed is refused and nothing is applied", async () => {
    const user = setupClarify();
    await type(user, "change the Fortune Oil quantity to 9");
    await screen.findByRole("group", { name: "Choose one" });
    const { batch } = await svc.view(batchId);
    const maggi = batch.review!.rows.find((r) => r.productName.value === "Maggi 70g")!;
    await svc.edit(batchId, { op: "set_row_field", rowId: maggi.id, field: "quantity", status: "present", value: "11" }, batch.revision);
    await user.click(screen.getByRole("button", { name: "Fortune Oil 1L — Gupta Kirana" }));
    expect((await screen.findByRole("alert")).textContent).toContain("document changed");
    expect(await oilQty()).toEqual({ sharma: 6, gupta: 3 });
  });
});

describe("no contradictory actions for a closed proposal (review v1.6)", () => {
  it("removes the Apply card once the server reports the proposal closed", async () => {
    const decide = vi.fn(async () => {});
    const props = { disabled: false, send: (text: string) => asApi(svc.interpretCommand(batchId, { text })), decide };
    const { rerender } = render(<CommandAssistant {...props} />);
    const user = userEvent.setup();
    await type(user, "change the Maggi quantity for Sharma General Store to 12");
    await screen.findByRole("region", { name: "Proposed change" });
    // A field edit elsewhere makes it stale; the page's proposal list reports it closed.
    const { batch } = await svc.view(batchId);
    await svc.edit(batchId, { op: "set_row_field", rowId: batch.review!.rows[0].id, field: "quantity", status: "present", value: "7" }, batch.revision);
    const closed = (await svc.openProposals(batchId)).closed;
    expect(closed).toHaveLength(1);
    rerender(<CommandAssistant {...props} closedProposalIds={closed.map((p) => p.id)} />);
    await vi.waitFor(() => expect(screen.queryByRole("region", { name: "Proposed change" })).toBeNull());
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Instruction for the assistant") as HTMLInputElement).disabled).toBe(false);
  });
});

describe("exact number before applying (D-033) and voice in the assistant (merge v2.2)", () => {
  it("sends the number shown in the card; a changed number is sent as typed, never the proposed one", async () => {
    // The page corrects the proposal and returns the one actually applied; the notice must name that one.
    const decide = vi.fn(async (p: Proposal) => ({ ...p, preview: { ...p.preview, summary: 'Set quantity to "13"' } }));
    render(<CommandAssistant disabled={false} send={(text) => asApi(svc.interpretCommand(batchId, { text }))} decide={decide} />);
    const user = userEvent.setup();
    await type(user, "change the Maggi quantity for Sharma General Store to 12");
    const field = (await screen.findByLabelText(/New quantity/)) as HTMLInputElement;
    expect(field.value).toBe("12");
    expect(screen.getByRole("region", { name: "Proposed change" }).textContent).toContain("was 10");
    await user.clear(field);
    await user.type(field, "13");
    await user.click(screen.getByRole("button", { name: "Apply change" }));
    await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    expect(decide.mock.calls[0]).toEqual([expect.objectContaining({ status: "pending" }), true, "13"]);
    expect((await screen.findByRole("status")).textContent).toBe('Applied: Set quantity to "13"');
    expect(await maggiQty()).toBe(10); // the page does the correction; the card itself changes nothing
  });

  it("a possibly misheard number is not pre-filled and cannot be applied until typed", async () => {
    const r = await svc.interpretCommand(batchId, { text: "change the Maggi quantity for Sharma General Store to 12" });
    if (r.status !== "proposal_created") throw new Error("expected a proposal");
    const misheard: Proposal = { ...r.proposal, valueCheck: { ...r.proposal.valueCheck!, mustRetype: true } };
    const onDecide = vi.fn();
    render(<WaitingProposals proposals={[misheard]} closed={[]} busy={false} onDecide={onDecide} onDismissClosed={() => {}} />);
    const user = userEvent.setup();
    const field = screen.getByLabelText(/Type the quantity you meant/) as HTMLInputElement;
    expect(field.value).toBe("");
    const apply = screen.getByRole("button", { name: "Apply change" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    await user.type(field, "12");
    await user.click(apply);
    expect(onDecide).toHaveBeenCalledWith(misheard, true, "12");
  });

  it("records, sends the audio once and shows the resulting proposal; a discarded recording sends nothing", async () => {
    const audio = new Uint8Array([1, 2, 3]);
    const recorder = { stop: vi.fn(async () => audio), cancel: vi.fn() };
    const startRecording = vi.fn(async () => recorder);
    const sendVoice = vi.fn(async () => asApi(svc.interpretCommand(batchId, { text: "change the Maggi quantity for Sharma General Store to 12" })));
    render(<CommandAssistant disabled={false} send={async () => { throw new Error("typed path not used"); }} sendVoice={sendVoice} startRecording={startRecording} decide={async () => {}} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Speak" }));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(recorder.cancel).toHaveBeenCalled();
    expect(sendVoice).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Nothing was sent");

    await user.click(screen.getByRole("button", { name: "Speak" }));
    expect(screen.getByText(/Listening/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop and send" }));
    await screen.findByRole("region", { name: "Proposed change" });
    expect(sendVoice).toHaveBeenCalledTimes(1);
    expect(sendVoice).toHaveBeenCalledWith(audio);
    expect(await maggiQty()).toBe(10); // still only a proposal
  });

  it("no microphone button without a voice route; a refused microphone is explained and sends nothing", async () => {
    const { unmount } = render(<CommandAssistant disabled={false} send={async () => { throw new Error("unused"); }} decide={async () => {}} />);
    expect(screen.queryByRole("button", { name: "Speak" })).toBeNull();
    unmount();
    const sendVoice = vi.fn();
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    render(<CommandAssistant disabled={false} send={async () => { throw new Error("unused"); }} sendVoice={sendVoice} startRecording={async () => { throw denied; }} decide={async () => {}} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Speak" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/microphone/i);
    expect(sendVoice).not.toHaveBeenCalled();
  });
});
