import { statSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { TraceRecord } from "../types.js";
import type { TimelineEntry } from "./read.js";

export function timelineSource(
  record: TraceRecord,
  source: Pick<Stats, "mtimeMs" | "size">,
) {
  const { requestSentAt, firstTokenAt, lastTokenAt } = record;
  return {
    sourceMtimeMs: source.mtimeMs,
    sourceSize: source.size,
    timing: { requestSentAt, firstTokenAt, lastTokenAt },
    firstChunkMs:
      firstTokenAt != null && requestSentAt != null
        ? firstTokenAt - requestSentAt
        : undefined,
  };
}

// Legacy rows predate per-record timestamps. Their index must at least be
// as new as each source. New rows survive unrelated appends without masking edits.
export function sourcesMatch(
  dir: string,
  entries: TimelineEntry[],
  indexTime: number,
) {
  return entries.every((entry) => {
    const source = statSync(join(dir, entry.seq + ".json"), {
      throwIfNoEntry: false,
    });
    return (
      source &&
      (entry.sourceMtimeMs == null
        ? source.mtimeMs <= indexTime
        : entry.sourceMtimeMs === source.mtimeMs &&
          entry.sourceSize === source.size)
    );
  });
}

// A partial index must never hide a source record or resurrect a deleted one.
export function parseTimelineIndex(
  raw: string,
  files: string[],
  dir: string,
): TimelineEntry[] {
  const pending = new Set(files.filter((f) => /^\d+\.json$/.test(f)));
  const entries: TimelineEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (
        !Number.isSafeInteger(entry?.seq) ||
        !pending.delete(entry.seq + ".json") ||
        typeof entry.requestAt !== "string" ||
        !Number.isFinite(Date.parse(entry.requestAt)) ||
        typeof entry.url !== "string" ||
        typeof entry.status !== "number"
      )
        return [];
      entries.push(entry);
    } catch {
      return [];
    }
  }
  if (
    pending.size ||
    !sourcesMatch(dir, entries, statSync(join(dir, "timeline.ndjson")).mtimeMs)
  )
    return [];
  return entries.sort((a, b) => a.seq - b.seq);
}
