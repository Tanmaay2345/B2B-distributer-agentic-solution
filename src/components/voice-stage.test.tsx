// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewState } from "@/domain/types";
import { IDLE_SCENE, type VoiceScene } from "./voice-scene";
import { VoiceStage } from "./voice-stage";

afterEach(cleanup);

const f = (value: string | null) => ({ status: value ? "present" : "missing", value, raw: value }) as never;
const row = (id: string, groupId: string, name: string) => ({ id, groupId, productName: f(name), quantity: f("4"), unit: f("cs"), rate: f(null), discountOrScheme: f(null) });
const review = { groups: [{ id: "g1", retailerName: f("Raju General Store"), deliveryOrInstructions: f(null) }], rows: [row("r1", "g1", "Colgate"), row("r2", "g1", "Lux")], documentNotes: [] } as unknown as ReviewState;
const show = (scene: Partial<VoiceScene>) =>
  render(<VoiceStage scene={{ ...IDLE_SCENE, ...scene }} review={review} issues={[]} disabled run={async () => undefined} readOnly />).container;
const states = (c: HTMLElement) => [...c.querySelectorAll("tbody tr")].map((r) => r.getAttribute("data-agent"));

describe("the tables as the agent's stage", () => {
  it("idle: the tables are plain, with no agent marks at all", () => {
    const c = show({});
    expect(states(c)).toEqual([null, null]);
    expect(c.querySelector(".agent-cursor")).toBeNull();
    expect(c.querySelector(".agent-done")).toBeNull();
  });

  it("understanding: the agent is at work and claims nothing", () => {
    const c = show({ stage: "understanding", table: true });
    expect(states(c)).toEqual(["pending", "pending"]);
    expect(c.querySelector(".agent-cursor")).toBeTruthy();
    expect(c.querySelector(".agent-stage")!.getAttribute("aria-busy")).toBe("true");
    expect(c.textContent).not.toContain("Its Done");
    expect(c.querySelector(".agent-stage")!.getAttribute("data-voice-task")).toBeNull();
  });

  it("a removal: the line is marked, the rest stay readable, and nothing says done", () => {
    const c = show({ stage: "confirm", task: "remove", rowId: "r2" });
    expect(states(c)).toEqual([null, "removing"]);
    expect(c.textContent).toContain("Lux");
    expect(c.querySelector(".agent-done")).toBeNull();
  });

  it("a confirmed change: says so, and only the changed cell is marked", () => {
    const c = show({ stage: "done", task: "update", rowId: "r1", cells: [{ id: "f-r1-quantity", transition: { before: "2", after: "4" } }] });
    expect(states(c)).toEqual([null, null]);
    expect([...c.querySelectorAll("[data-agent-cell]")].map((e) => e.id)).toEqual(["f-r1-quantity"]);
  });

  it("finishing has no words: the changed cell and the spoken reply say it (D-095)", () => {
    const c = show({ stage: "done", task: "update", rowId: "r1", cells: [{ id: "f-r1-quantity", transition: { before: "2", after: "4" } }] });
    expect(c.querySelector(".agent-done")).toBeNull();
    expect(c.textContent).not.toMatch(/it'?s done/i);
    expect(c.querySelector('[data-agent-cell="saved"]')).toBeTruthy();
  });

  it("a change applied straight from the blurred tables sharpens them", () => {
    const c = show({ stage: "done", task: "update", rowId: "r1", cells: [{ id: "f-r1-quantity" }], blurred: true });
    expect(states(c)).toEqual(["done", "done"]);
    expect([...c.querySelectorAll("[data-agent-cell]")].map((e) => e.id)).toEqual(["f-r1-quantity"]);
  });

  it("no agent row marks replace a cell target", () => {
    const c = show({ stage: "confirm", task: "update", rowId: "r1", cells: [{ id: "f-r1-quantity" }] });
    expect(states(c)).toEqual([null, null]);
    expect(c.querySelector(".agent-stage")!.getAttribute("data-agent-field")).toBeNull();
  });

  it("each task reaches the page, so each can look different", () => {
    for (const task of ["update", "move", "remove", "add", "undo"] as const) {
      const c = show({ stage: "applying", task, rowId: "r1" });
      expect(c.querySelector(".agent-stage")!.className).toContain(`task-${task}`);
      cleanup();
    }
  });

  it("one retailer: the page title names it, so the table's own heading steps back", () => {
    expect(show({}).querySelector(".agent-stage")!.hasAttribute("data-single")).toBe(true);
  });
});

describe("embedded in another page (D-097)", () => {
  const scrolled = vi.fn();
  const stage = (scene: Partial<VoiceScene>) => <VoiceStage embedded scene={{ ...IDLE_SCENE, ...scene }} review={review} issues={[]} disabled run={async () => undefined} />;

  it("keeps the page's look: a single retailer keeps its heading", () => {
    const { container } = render(stage({}));
    expect(container.querySelector(".agent-stage")!.classList.contains("embedded")).toBe(true);
    expect(container.querySelector(".agent-stage")!.hasAttribute("data-single")).toBe(false);
  });

  it("brings the tables into view once a command is sent, and not before", () => {
    Element.prototype.scrollIntoView = scrolled;
    const { rerender } = render(stage({ stage: "listening" }));
    expect(scrolled).not.toHaveBeenCalled();
    rerender(stage({ stage: "hearing" })); // D-160: not yet known to be a table command
    expect(scrolled).not.toHaveBeenCalled();
    rerender(stage({ stage: "hearing", table: true }));
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it("D-160: while a command is unknown or is an upload, the table rests: no line at work, no cursor, no intro", () => {
    for (const s of [{ stage: "hearing" as const }, { stage: "understanding" as const }]) {
      const c = show(s);
      expect(states(c).every((x) => x === null)).toBe(true);
      expect(c.querySelector(".agent-cursor")).toBeNull();
      expect(c.querySelector(".agent-stage.intro")).toBeNull();
      expect(c.querySelector(".agent-stage")!.getAttribute("data-voice-stage")).toBe("idle");
    }
  });
});
