import { matchToolExecutions, otlpId as id, toolSpan, type ToolExecution } from "./tool-execution.js";
import type { TraceRecord } from "../types.js";
import type { Block, Entry } from "../model/types.js";
import { detectAndParse, totalInputTokens } from "../parse/index.js";
import { parseSSE } from "../transform/sse.js";

function jsonOrText(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// A compatible endpoint may serve another provider's models. Only identify
// known hosts, never infer the provider from the wire protocol or model.
const providers = new Map([
  ["api.openai.com", "openai"],
  ["api.anthropic.com", "anthropic"],
  ["api.deepseek.com", "deepseek"],
  ["api.groq.com", "groq"],
  ["api.mistral.ai", "mistral"],
  ["api.x.ai", "x_ai"],
  ["openrouter.ai", "openrouter"],
]);

function imageUrl(source: string) {
  const match = /^data:([^;]+);base64,/.exec(source);
  if (match)
    return {
      type: "blob",
      modality: "image",
      mime_type: match[1],
      content: source.slice(match[0].length),
    } as const;
  return { type: "uri", modality: "image", uri: source } as const;
}

function otherPart(content: unknown, original: string) {
  return { type: "_OTHER", type_original: original, content } as const;
}

// https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/README.md#undocumented-types
function part(block: Block, provider: string) {
  switch (block.type) {
    case "text":
      return { type: "text", content: block.text } as const;
    case "thinking":
      return { type: "reasoning", content: block.thinking } as const;
    case "tc":
      return {
        type: "tool_call",
        id: block.id,
        name: block.name,
        arguments: jsonOrText(block.arguments),
      } as const;
    case "tr":
      return { type: "tool_call_response", id: block.toolCallId, response: block.content } as const;
    case "image": {
      const source = block.source;
      if (typeof source === "string") return imageUrl(source);
      if (source && typeof source === "object") {
        if ("url" in source && typeof source.url === "string")
          return imageUrl(source.url);
        if ("data" in source && typeof source.data === "string")
          return {
            type: "blob",
            modality: "image",
            content: source.data,
            mime_type: "media_type" in source && typeof source.media_type === "string"
              ? source.media_type : undefined,
          } as const;
      }
      return otherPart(source, "image");
    }
    case "other": {
      // The OpenAI parsers wrap media and normalize some server tool names.
      const raw = block.raw as { type?: unknown; source?: unknown; data?: unknown } | null;
      const type = raw?.type;
      if (provider === "openai-chat" && type === "audio")
        return otherPart(raw?.data, "input_audio");
      if (provider === "openai-responses") {
        if (type === "image" || type === "file") {
          const source = raw?.source as { image_url?: unknown; file_id?: unknown } | undefined;
          if (type === "image" && typeof source?.image_url === "string")
            return imageUrl(source.image_url);
          if (type === "image" && typeof source?.file_id === "string")
            return { type: "file", modality: "image", file_id: source.file_id } as const;
          return otherPart(source, "input_" + type);
        }
        if (type === "web_search" || type === "file_search")
          return otherPart(raw, type + "_call");
        if (type === "computer_use") return otherPart(raw, "computer_call");
      }
      return otherPart(raw, typeof type === "string" && type ? type : "Object");
    }
    case "td":
      return {
        type: "function",
        name: block.name,
        description: block.description,
        parameters: block.inputSchema,
      } as const;
  }
}

function message(entry: Entry, provider: string) {
  const role = entry.blocks.every((b) => b.type === "tr") ? "tool" : entry.role;
  return { role: role ?? "user", parts: entry.blocks.map(block => part(block, provider)) };
}

function finishReason(body: unknown): string | undefined {
  if (typeof body === "string") {
    for (const { data } of parseSSE(body).reverse()) {
      const parsed = jsonOrText(data);
      if (parsed && typeof parsed === "object") {
        const reason = finishReason(parsed);
        if (reason) return reason;
      }
    }
    return;
  }
  if (!body || typeof body !== "object") return;
  const data = body as {
    choices?: { finish_reason?: unknown }[];
    stop_reason?: unknown;
    delta?: { stop_reason?: unknown };
    response?: { status?: unknown };
    status?: unknown;
  };
  const reason =
    data.choices?.[0]?.finish_reason ??
    data.stop_reason ??
    data.delta?.stop_reason ??
    data.response?.status ??
    data.status;
  return typeof reason === "string" ? reason : undefined;
}

export function genAiAttributes(
  record: TraceRecord,
  parsed = detectAndParse(record),
  sessionId?: string,
) {
  const boundary = parsed.inputMessageCount ?? parsed.msgs.length;
  const input = parsed.msgs.slice(0, boundary).map(entry => message(entry, parsed.provider));
  const toPart = (block: Block) => part(block, parsed.provider);
  // Responses API may split one generation into multiple output items.
  const parts = parsed.msgs.slice(boundary).flatMap((entry) => entry.blocks.map(toPart));
  const reason = finishReason(record.response?.body);
  const { usage } = parsed;
  const model = (record.request.body as { model?: unknown } | null)?.model;
  const url = URL.canParse(record.request.url) ? new URL(record.request.url) : undefined;
  return {
    "gen_ai.operation.name": "chat",
    "gen_ai.conversation.id": sessionId,
    "gen_ai.provider.name": url && providers.get(url.hostname),
    "gen_ai.request.model": typeof model === "string" ? model : (parsed.model ?? undefined),
    "gen_ai.response.model": record.response ? (parsed.model ?? undefined) : undefined,
    "gen_ai.request.stream": parsed.stream,
    "opencode_trace.input_warning": parsed.inputWarning,
    "gen_ai.system_instructions": parsed.sys?.blocks.map(toPart),
    "gen_ai.tool.definitions": parsed.tool?.blocks.map(toPart),
    "gen_ai.input.messages": input,
    "gen_ai.output.messages": parts.length
      ? [{ role: "assistant", parts, finish_reason: reason ?? "unknown" }]
      : [],
    "gen_ai.response.finish_reasons": reason ? [reason] : undefined,
    "gen_ai.usage.input_tokens": totalInputTokens(usage),
    "gen_ai.usage.cache_read.input_tokens": usage?.inputHitTokens ?? undefined,
    "gen_ai.usage.cache_write.input_tokens": usage?.cacheWriteTokens,
    "gen_ai.usage.output_tokens": usage?.outputTokens ?? undefined,
    "server.address": url?.hostname,
    "http.request.method": record.request.method,
    "http.response.status_code": record.response?.status,
  };
}

function attributeValue(value: unknown) {
  if (typeof value === "number") return { intValue: String(value) };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === "string")) {
    return { arrayValue: { values: value.map((stringValue) => ({ stringValue })) } };
  }
  // Structured GenAI span attributes use JSON strings for SDK compatibility.
  return { stringValue: JSON.stringify(value) };
}

function nanos(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < 0) throw new Error("Cannot export an invalid trace timestamp");
  return (BigInt(ms) * 1_000_000n).toString();
}

// OTLP/HTTP JSON ExportTraceServiceRequest. No headers, URL queries or stacks.
export function exportOtlp(
  sessionId: string,
  records: TraceRecord[],
  tools: ToolExecution[] = [],
  include: (id: number) => boolean = () => true,
) {
  const traceId = id(sessionId, 32);
  const parentSpanId = id(sessionId + "/session", 16);
  // Resolve reused call IDs against the whole session before applying a
  // CLI request range, so a later tool cannot move into the selected range.
  const steps = records.filter(record => tools.length || include(record.id)).map(record => ({
    id: record.id,
    requestAt: record.requestAt,
    record,
    parsed: detectAndParse(record),
  }));
  const executions = matchToolExecutions(steps, tools);
  const selected = steps.filter(step => include(step.id));
  const http = selected.map(({ record, parsed }) => {
    const attributes = genAiAttributes(record, parsed, sessionId);
    const failed = !!record.error || (record.response?.status ?? 0) >= 400;
    return {
      traceId,
      parentSpanId,
      spanId: id(sessionId + "/" + record.id, 16),
      name: ["chat", attributes["gen_ai.request.model"]].filter(Boolean).join(" "),
      kind: 3, // SPAN_KIND_CLIENT
      startTimeUnixNano: nanos(record.requestAt),
      endTimeUnixNano: nanos(record.responseAt),
      attributes: Object.entries({
        ...attributes,
        "error.type": failed ? String(record.response?.status ?? "network_error") : undefined,
      })
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => ({ key, value: attributeValue(value) })),
      status: { code: failed ? 2 : 0 },
    };
  });
  const toolSpans = selected.flatMap(step =>
    (executions.get(step.id) ?? []).flatMap(tool => {
      if (!tool) return [];
      const outer = toolSpan(sessionId, tool);
      return [outer, ...(tool.children ?? []).map(child => toolSpan(sessionId, child, outer.spanId))];
    }),
  );
  const calls = [...http, ...toolSpans];
  // A single internal span owns the observed session range, including gaps
  // and parallel requests. Tool durations cannot be derived from these gaps.
  const spans = calls.length
    ? [
        {
          traceId,
          spanId: parentSpanId,
          kind: 1,
          name: "session",
          startTimeUnixNano: calls.reduce(
            (min, s) => (BigInt(s.startTimeUnixNano) < BigInt(min) ? s.startTimeUnixNano : min),
            calls[0].startTimeUnixNano,
          ),
          endTimeUnixNano: calls.reduce(
            (max, s) => (BigInt(s.endTimeUnixNano) > BigInt(max) ? s.endTimeUnixNano : max),
            calls[0].endTimeUnixNano,
          ),
          attributes: [{ key: "gen_ai.conversation.id", value: { stringValue: sessionId } }],
          status: { code: 0 },
        },
        ...calls,
      ]
    : [];
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "opencode" } }] },
        scopeSpans: [{ scope: { name: "@opencode-trace/core" }, spans }],
      },
    ],
  };
}
