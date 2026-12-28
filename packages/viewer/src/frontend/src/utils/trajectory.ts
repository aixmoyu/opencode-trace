import type { format } from "@opencode-trace/core";

// HTTP boundaries and tool hook timestamps share a Unix millisecond clock.
export type Mode = "Events" | "Active" | "Elapsed";
export type Kind =
  | "System"
  | "User"
  | "Assistant"
  | "Tool"
  | "Result"
  | "Compaction"
  | "Error"
  | "Title"
  | "Generate";
export interface Activity {
  key: string;
  id: number;
  turn: number;
  kind: Kind;
  text: string;
  start: number;
  end: number;
  firstChunkMs?: number;
  callIndex?: number;
  execution?: format.ToolExecution;
}
export type Interval = { start: number; end: number };
export const overlaps = (a: Interval, b: Interval) =>
  a.start <= b.end && a.end >= b.start;
export const lane = (kind: Kind) =>
  kind === "System" || kind === "User"
    ? 0
    : kind === "Tool" || kind === "Result"
      ? 2
      : 1;

// Connect consecutive lanes within a request without widening either span.
// Timed markers share the model's start (input/result) or end (tool call).
function junction(previous: Activity | undefined, event: Activity, mode: Mode) {
  if (mode !== "Events") {
    if (event.kind === "User" || event.kind === "System") return "to-model";
    if (lane(event.kind) === 2) return "from-model";
    return;
  }
  if (!previous) return;
  const delta = lane(event.kind) - lane(previous.kind);
  if (delta === 0) return "divider";
  if (event.id !== previous.id || Math.abs(delta) !== 1) return;
  return delta > 0 ? "from-above" : "from-below";
}

export function project(events: Activity[], mode: Mode) {
  const timed = mode !== "Events";
  const ordered = timed
    ? events
        .filter((e) => Number.isFinite(e.start))
        .sort((a, b) => a.start - b.start)
    : events;
  const origin = timed ? (ordered[0]?.start ?? 0) : 0;
  let covered = origin;
  let idle = 0;
  let length = 1;
  const modelRows: number[] = [];
  const toolEnds: number[] = [];
  const modelEnds = new Map<number, number>();
  const turns = new Map<number, number>();
  const spans = ordered.map((event, i) => {
    // Collapse only uncovered time. Concurrent requests keep their real overlap.
    if (mode === "Active") idle += Math.max(0, event.start - covered);
    covered = Math.max(covered, event.end);
    const start = timed ? event.start - origin - idle : i;
    const end = timed ? event.end - origin - idle : i + 1;
    if (!turns.has(event.turn)) turns.set(event.turn, start);
    length = Math.max(length, end);
    let join = junction(ordered[i - 1], event, mode);
    let row = lane(event.kind);
    if (timed && (row === 1 || event.execution)) {
      // Assign models and tools independently. Neither concurrent work nor
      // an extra display row changes the shared time coordinate.
      const ends = row === 1 ? modelRows : toolEnds;
      const free = ends.findIndex((t) => t <= start);
      const index = free < 0 ? ends.length : free;
      join =
        ends[index] === start
          ? "divider"
          : event.execution && index === 0 && modelEnds.get(event.id) === start
            ? "from-model"
            : undefined;
      if (row === 1) modelEnds.set(event.id, end);
      ends[index] = end;
      row += index;
    }
    return { start, end, event, row, junction: join };
  });
  const modelCount = Math.max(1, modelRows.length);
  if (modelCount > 1) {
    for (const span of spans) {
      if (lane(span.event.kind) === 2) span.row += modelCount - 1;
      // A connector across other requests would imply a false relationship.
      if (span.junction !== "divider") span.junction = undefined;
    }
  }
  return {
    spans,
    length,
    turns,
    modelRows: modelCount,
    toolRows: Math.max(1, toolEnds.length),
  };
}

export function viewport(
  length: number,
  width: number,
  left: number,
): Interval {
  const size = Math.min(length, Math.max(1, width));
  const start = Math.min(length - size, Math.max(0, left));
  return { start, end: start + size };
}

export function requestKind(purpose?: string, isUserCall?: boolean) {
  switch (purpose) {
    case "title":
      return "TITLE";
    case "compaction":
      return "COMPACTION";
    case "generate":
      return "GENERATE";
    default:
      return isUserCall ? "USER" : "AGENT";
  }
}

// Invalid ends leave a start marker but no measured duration.
export function requestTiming(rec: {
  requestAt?: string;
  responseAt?: string;
}) {
  const start = Date.parse(rec.requestAt ?? "");
  const end = Date.parse(rec.responseAt ?? "");
  return {
    start,
    end: end >= start ? end : start,
    duration: end >= start ? end - start : null,
  };
}
