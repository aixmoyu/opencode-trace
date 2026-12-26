import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toolSpan, type ToolExecution } from "../format/tool-execution.js";
import { isSessionId } from "./location.js";

export const TOOL_SPANS_FILE = "tools.ndjson";

// Called under the same storage lock as session deletion. Never create a
// directory for a late callback or change the original HTTP recording.
export function appendToolExecution(
  sessionId: string,
  root: string,
  tool: ToolExecution,
  parentSpanId?: string,
) {
  if (
    !isSessionId(sessionId) ||
    tool.end < tool.start ||
    !tool.callId ||
    !tool.name
  )
    return;
  const dir = join(root, sessionId);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const path = join(dir, TOOL_SPANS_FILE);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return;
  appendFileSync(
    path,
    JSON.stringify(toolSpan(sessionId, tool, parentSpanId)) + "\n",
  );
}

export function readToolExecutions(
  sessionId: string,
  root: string,
): ToolExecution[] {
  if (!isSessionId(sessionId)) return [];
  let data: string;
  try {
    data = readFileSync(join(root, sessionId, TOOL_SPANS_FILE), "utf8");
  } catch {
    return [];
  }
  const spans = new Map<string, { tool: ToolExecution; parent: string }>();
  for (const line of data.split("\n")) {
    if (!line) continue;
    try {
      const span = JSON.parse(line);
      const fields = new Map<string, unknown>();
      for (const { key, value } of span.attributes)
        fields.set(key, value.stringValue);
      const callId = fields.get("gen_ai.tool.call.id");
      const name = fields.get("gen_ai.tool.name");
      if (
        fields.get("gen_ai.operation.name") !== "execute_tool" ||
        typeof callId !== "string" ||
        !callId ||
        typeof name !== "string" ||
        !name
      )
        continue;
      const times = [span.startTimeUnixNano, span.endTimeUnixNano];
      if (!times.every((t) => typeof t === "string" && /^\d{1,20}$/.test(t)))
        continue;
      const [start, end] = times.map((t) => Number(BigInt(t) / 1000000n));
      if (end >= start && typeof span.spanId === "string") {
        spans.set(span.spanId, {
          parent: span.parentSpanId,
          tool: { callId, name, start, end, failed: span.status?.code === 2 },
        });
      }
    } catch {
      // A torn or malformed line must not hide the rest of the session.
    }
  }
  // Inner Code Mode calls finish before their enclosing execute span.
  // Only accept a direct link to a top-level invocation, never a cycle.
  const executions: ToolExecution[] = [];
  for (const { parent, tool } of spans.values()) {
    const outer = spans.get(parent);
    if (!outer) executions.push(tool);
    else if (
      !spans.has(outer.parent) &&
      outer.tool.start <= tool.start &&
      tool.end <= outer.tool.end
    )
      (outer.tool.children ??= []).push(tool);
  }
  return executions;
}
