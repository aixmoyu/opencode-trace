import { describe, it, expect } from "vitest";
import { project, lane, overlaps, viewport, type Activity } from "./trajectory";

const activity = (
  id: number,
  kind: Activity["kind"],
  start: number,
  end = start,
): Activity => ({
  key: id + kind,
  id,
  kind,
  turn: id === 3 ? 2 : 1,
  text: kind,
  start,
  end,
});
const events = [
  activity(1, "User", 100),
  activity(1, "Assistant", 100, 600),
  activity(1, "Tool", 600),
  activity(2, "Assistant", 300, 800),
  activity(3, "Result", 1800),
  activity(3, "Assistant", 1800, 2000),
];
describe("Trajectory overview", () => {
  it("joins input, model and tool edges without bridging separate requests", () => {
    const model = project(events, "Events");
    expect(model.spans.map((s) => s.junction)).toEqual([
      undefined,
      "from-above",
      "from-above",
      undefined,
      undefined,
      "from-below",
    ]);
    expect(model.spans[0].end).toBe(model.spans[1].start);
  });
  it("separates back-to-back models while preserving elapsed gaps", () => {
    const steps = [events[0], events[1], events[2], events[4], events[5]];
    const active = project(steps, "Active");
    expect(active.spans.map((s) => s.junction)).toEqual([
      "to-model",
      undefined,
      "from-model",
      "from-model",
      "divider",
    ]);
    const elapsed = project(steps, "Elapsed");
    expect(elapsed.spans[4].junction).toBeUndefined();
    expect(elapsed.spans[4].start - elapsed.spans[1].end).toBe(1200);
  });
  it("keeps event order and gives inputs and tools equal space", () => {
    const model = project(events, "Events");
    expect(model.spans.map((s) => lane(s.event.kind))).toEqual([
      0, 1, 2, 1, 2, 1,
    ]);
    expect(model.spans.map((s) => s.end - s.start)).toEqual([1, 1, 1, 1, 1, 1]);
    expect([...model.turns]).toEqual([
      [1, 0],
      [2, 4],
    ]);
  });
  it("removes only idle periods when requests overlap", () => {
    const active = project(events, "Active");
    expect(active.length).toBe(900);
    expect(active.spans.map((s) => [s.start, s.end])).toEqual([
      [0, 0],
      [0, 500],
      [200, 700],
      [500, 500],
      [700, 700],
      [700, 900],
    ]);
    expect(project(events, "Elapsed").length).toBe(1900);
  });
  it("selects all intersecting intervals including zero-duration boundary markers", () => {
    const model = project(events, "Elapsed");
    expect(
      model.spans
        .filter((s) => overlaps(s, { start: 500, end: 520 }))
        .map((s) => s.event.kind),
    ).toEqual(["Assistant", "Assistant", "Tool"]);
  });
  it("does not invent durations or place missing timestamps at epoch zero", () => {
    const untimed = [activity(1, "Assistant", NaN)];
    expect(project(untimed, "Events").spans).toHaveLength(1);
    expect(project(untimed, "Elapsed").spans).toHaveLength(0);
    expect(project([events[0]], "Active").length).toBe(1);
  });
  it("clamps panning and zoom to the recorded domain", () => {
    expect(viewport(150, 50, -15)).toEqual({ start: 0, end: 50 });
    expect(viewport(150, 50, 138)).toEqual({ start: 100, end: 150 });
    expect(viewport(150, 200, 32)).toEqual({ start: 0, end: 150 });
  });
});

it.each(["Active", "Elapsed"] as const)(
  "gives nested, simultaneous and partially overlapping models separate rows in %s",
  (mode) => {
    const spans = project(
      [
        activity(1, "Title", 0, 1000),
        activity(2, "Assistant", 0, 1000),
        activity(3, "Assistant", 10, 200),
        activity(4, "Assistant", 200, 1200),
        activity(5, "Assistant", 900, 1500),
        activity(6, "Tool", 1100),
      ],
      mode,
    );
    expect(spans.spans.map((s) => s.row)).toEqual([1, 2, 3, 3, 4, 5]);
    expect(spans.modelRows).toBe(4);
    expect(spans.length).toBe(1500);
  },
);
