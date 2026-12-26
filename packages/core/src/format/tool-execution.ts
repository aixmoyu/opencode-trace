import { createHash } from "node:crypto";
import type { Conversation } from "../model/types.js";

export interface ToolExecution {
  callId: string;
  name: string;
  start: number;
  end: number;
  failed: boolean;
  children?: ToolExecution[];
}

export const otlpId = (key: string, length: number) =>
  createHash("sha256").update(key).digest("hex").slice(0, length);

export function toolSpanId(
  sessionId: string,
  tool: Pick<ToolExecution, "callId" | "start">,
) {
  return otlpId(
    JSON.stringify([sessionId, "execute_tool", tool.callId, tool.start]),
    16,
  );
}

// One OTLP JSON Span per line on disk. Regenerate the trace and parent IDs
// on export because a ZIP import can rename the session.
export function toolSpan(
  sessionId: string,
  tool: ToolExecution,
  parentSpanId = otlpId(sessionId + "/session", 16),
) {
  const fields = {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.conversation.id": sessionId,
    "gen_ai.tool.name": tool.name,
    "gen_ai.tool.call.id": tool.callId,
    ...(tool.failed ? { "error.type": "tool_error" } : {}),
  };
  return {
    traceId: otlpId(sessionId, 32),
    parentSpanId,
    spanId: toolSpanId(sessionId, tool),
    name: "execute_tool " + tool.name,
    kind: 1,
    startTimeUnixNano: (BigInt(tool.start) * 1000000n).toString(),
    endTimeUnixNano: (BigInt(tool.end) * 1000000n).toString(),
    attributes: Object.entries(fields).map(([key, stringValue]) => ({
      key,
      value: { stringValue },
    })),
    status: { code: tool.failed ? 2 : 0 },
  };
}

// Match only generated calls. A later HTTP input often repeats every earlier
// call. Neither response order nor the position of a result identifies a tool.
export function matchToolExecutions(
  records: { id: number; requestAt?: string; parsed: Conversation }[],
  tools: ToolExecution[],
) {
  const matches = new Map<number, (ToolExecution | null)[]>();
  if (!tools.length) return matches;
  const calls = new Map<
    string,
    { at: number; index: number; slots: (ToolExecution | null)[] }[]
  >();
  for (const { id, requestAt, parsed } of records) {
    const output = parsed.msgs
      .slice(parsed.inputMessageCount ?? parsed.msgs.length)
      .flatMap((m) => m.blocks)
      .filter((b) => b.type === "tc");
    if (!output.length) continue;
    const slots = Array<ToolExecution | null>(output.length).fill(null);
    matches.set(id, slots);
    const at = Date.parse(requestAt ?? "");
    output.forEach((call, index) => {
      if (!call.id) return;
      const list = calls.get(call.id) ?? [];
      list.push({ at, index, slots });
      calls.set(call.id, list);
    });
  }
  for (const list of calls.values()) list.sort((a, b) => b.at - a.at);
  for (const tool of tools) {
    const list = calls.get(tool.callId);
    if (!list) continue;
    // Some providers reuse IDs. Choose the latest request already started,
    // including streaming calls that began before the final response chunk.
    const owner = list.find((c) => c.at <= tool.start);
    if (owner && !owner.slots[owner.index]) owner.slots[owner.index] = tool;
  }
  return matches;
}
