import type { Conversation, Entry, Block } from "../parse/types.js";
import type { TraceRecord } from "../types.js";
import type {
  RequestChange,
  SessionTimeline,
  Delta,
  EntryDelta,
  SessionMetadata,
  TokenUsage,
  LatencyStats,
  DurationStats,
  TimelineRecord,
} from "./types.js";
import { matchToolExecutions, type ToolExecution } from "../format/tool-execution.js";
import { calculateLatency } from "../parse/detect.js";

// Compare full payloads, counting duplicates. A tool can keep its name and
// call ID while its schema, arguments or result change.
function difference(current: Block[], previous: Block[]): Block[] {
  const counts = new Map<string, number>();
  for (const block of previous) {
    const key = JSON.stringify(block);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return current.filter(block => {
    const key = JSON.stringify(block);
    const count = counts.get(key) ?? 0;
    if (!count) return true;
    counts.set(key, count - 1);
    return false;
  });
}

function compareEntry(prev?: Entry, curr?: Entry): EntryDelta | undefined {
  const before = prev?.blocks ?? [];
  const after = curr?.blocks ?? [];
  const added = difference(after, before);
  const removed = difference(before, after);
  if (added.length || removed.length) return { id: (curr ?? prev)!.id, added, removed };
}

export function diffConversations(
  prev: Conversation,
  curr: Conversation,
  currRequestId: number,
  requestMsgs?: Entry[],
): RequestChange {
  const delta: Delta = { msgs: [] };

  const sys = compareEntry(prev.sys, curr.sys);
  const tool = compareEntry(prev.tool, curr.tool);
  if (sys) delta.sys = sys;
  if (tool) delta.tool = tool;

  // Stable IDs are content-based, so identical messages may occur more than once.
  const remaining = new Map<string, Entry[]>();
  for (const msg of prev.msgs) {
    const key = JSON.stringify([msg.role, msg.id]);
    const entries = remaining.get(key) ?? [];
    entries.push(msg);
    remaining.set(key, entries);
  }
  for (const msg of curr.msgs) {
    const before = remaining.get(JSON.stringify([msg.role, msg.id]))?.shift();
    const diff = compareEntry(before, msg);
    if (diff) delta.msgs.push(diff);
  }
  for (const entries of remaining.values()) {
    for (const msg of entries) delta.msgs.push({ id: msg.id, added: [], removed: msg.blocks });
  }

  const isUserCall = checkIsUserCall(requestMsgs ?? extractRequestMsgs(curr));

  return {
    requestId: currRequestId,
    delta,
    interRequestDuration: null,
    isUserCall,
  };
}

function buildInitialChange(
  conv: Conversation,
  requestId: number,
  requestMsgs?: Entry[],
): RequestChange {
  const delta: Delta = { msgs: [] };

  if (conv.sys) {
    delta.sys = { id: conv.sys.id, added: conv.sys.blocks, removed: [] };
  }
  if (conv.tool) {
    delta.tool = { id: conv.tool.id, added: conv.tool.blocks, removed: [] };
  }
  for (const msg of conv.msgs) {
    delta.msgs.push({ id: msg.id, added: msg.blocks, removed: [] });
  }

  const isUserCall = checkIsUserCall(requestMsgs ?? extractRequestMsgs(conv));

  return { requestId, delta, interRequestDuration: null, isUserCall };
}

function checkIsUserCall(msgs: Entry[]): boolean {
  if (msgs.length === 0) return false;
  const lastMsg = msgs[msgs.length - 1];
  if (!lastMsg.blocks || lastMsg.blocks.length === 0) return false;
  if (lastMsg.role !== "user") return false;
  if (lastMsg.blocks.some((b) => b.type === "tr" || b.type === "tc")) return false;
  return lastMsg.blocks.some((b) => b.type === "text" || b.type === "image");
}

function extractRequestMsgs(conv: Conversation): Entry[] {
  if (conv.inputMessageCount != null) return conv.msgs.slice(0, conv.inputMessageCount);
  return conv.msgs.filter((m) => m.role !== "assistant");
}

export function buildSessionTimeline(
  sessionId: string,
  records: TimelineRecord[],
): SessionTimeline {
  const changes: RequestChange[] = [];
  let prev: Conversation | null = null;
  let prevRequestAt: string | null = null;

  for (const rec of records) {
    const curr = rec.parsed as Conversation;
    const requestMsgs = rec.requestMsgs;
    const requestAt = rec.requestAt;

    let interRequestDuration: number | null = null;
    if (prevRequestAt && requestAt) {
      const prevTime = new Date(prevRequestAt).getTime();
      const currTime = new Date(requestAt).getTime();
      if (currTime >= prevTime) interRequestDuration = currTime - prevTime;
    }

    let change: RequestChange;
    if (!prev) {
      change = buildInitialChange(curr, rec.id, requestMsgs);
    } else {
      change = diffConversations(prev, curr, rec.id, requestMsgs);
    }

    change.interRequestDuration = interRequestDuration;
    changes.push(change);

    prev = curr;
    prevRequestAt = requestAt ?? null;
  }

  return {
    sessionId,
    totalRequests: records.length,
    changes,
  };
}

export function buildSessionMetadata(
  sessionId: string,
  records: { id: number; record?: TraceRecord; timing?: Pick<TraceRecord, "requestSentAt" | "firstTokenAt" | "lastTokenAt">; parsed: Conversation; requestAt?: string; responseAt?: string }[],
  folderPath?: string,
  tools: ToolExecution[] = [],
): SessionMetadata {
  let inputMissTokens = 0;
  let inputHitTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;

  const ttftValues: number[] = [];
  const tpotValues: number[] = [];

  let first = Infinity;
  let last = -Infinity;
  let totalRequestDuration = 0;
  let agentGap = 0;
  let previousEnd: number | undefined;

  for (const rec of records) {
    const usage = rec.parsed.usage;
    if (usage) {
      inputMissTokens += usage.inputMissTokens ?? 0;
      inputHitTokens += usage.inputHitTokens ?? 0;
      cacheWriteTokens += usage.cacheWriteTokens ?? 0;
      outputTokens += usage.outputTokens ?? 0;
    }

    const timing = rec.timing ?? rec.record;
    if (timing) {
      const latency = calculateLatency(timing, usage?.outputTokens);
      if (latency) {
        if (latency.ttft != null) ttftValues.push(latency.ttft);
        if (latency.tpot != null) tpotValues.push(latency.tpot);
      }
    }

    const start = Date.parse(rec.requestAt ?? rec.record?.requestAt ?? "");
    const end = Date.parse(rec.responseAt ?? rec.record?.responseAt ?? "");
    if (!Number.isFinite(start) || !(end >= start)) continue;
    first = Math.min(first, start);
    last = Math.max(last, end);
    totalRequestDuration += end - start;
    if (previousEnd != null && !checkIsUserCall(extractRequestMsgs(rec.parsed))) {
      agentGap += Math.max(0, start - previousEnd);
    }
    previousEnd = end;
  }

  // Use the same generated calls as the timeline and OTLP. Parallel tools
  // extend the wall clock boundary, never the sum of HTTP request durations.
  if (tools.length) {
    const matches = matchToolExecutions(records.map(({ id, parsed, requestAt, record }) =>
      ({ id, parsed, requestAt: requestAt ?? record?.requestAt })), tools);
    for (const slots of matches.values()) {
      for (const tool of slots) {
        if (!tool || !(tool.end >= tool.start)) continue;
        first = Math.min(first, tool.start);
        last = Math.max(last, tool.end);
      }
    }
  }

  const totalInput = inputMissTokens + inputHitTokens + cacheWriteTokens;
  const totalTokens = totalInput + outputTokens;
  const cacheHitRate = totalInput > 0 ? inputHitTokens / totalInput : 0;

  let latencyStats: LatencyStats | null = null;
  if (ttftValues.length > 0 || tpotValues.length > 0) {
    const avgTTFT =
      ttftValues.length > 0
        ? ttftValues.reduce((a, b) => a + b, 0) / ttftValues.length
        : null;
    const maxTTFT = ttftValues.length > 0 ? Math.max(...ttftValues) : null;
    const avgTPOT =
      tpotValues.length > 0
        ? tpotValues.reduce((a, b) => a + b, 0) / tpotValues.length
        : null;
    const maxTPOT = tpotValues.length > 0 ? Math.max(...tpotValues) : null;

    latencyStats = {
      avgTTFT,
      maxTTFT,
      avgTPOT,
      maxTPOT,
      streamRequestCount: ttftValues.length,
    };
  }

  const durationStats: DurationStats | null = last >= first
    ? { wallTime: last - first, agentTime: totalRequestDuration + agentGap, totalRequestDuration }
    : null;

  return {
    sessionId,
    tokenUsage: {
      inputMissTokens,
      inputHitTokens,
      ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
      outputTokens,
      totalTokens,
      cacheHitRate,
    },
    latencyStats,
    durationStats,
    requestCount: records.length,
    subSessions: [],
    parentSession: null,
    createdAt: null,
    updatedAt: null,
    folderPath,
  };
}
