import type { TraceRecord } from "../types.js";
import type { Conversation, Entry } from "./types.js";
import { findParser } from "./registry.js";
import { createMsgEntry } from "./utils.js";
import {
  sseOpenaiChatParse,
  sseOpenaiResponsesParse,
  sseAnthropicParse,
} from "../transform/index.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fallbackParse(reqBody: unknown, inputWarning?: string): Conversation {
  const msgs: Conversation["msgs"] = [];
  if (isRecord(reqBody) && Array.isArray(reqBody.messages)) {
    for (const msg of reqBody.messages as unknown[]) {
      if (isRecord(msg)) {
        const blocks: Conversation["msgs"][number]["blocks"] = [];
        if (typeof msg.content === "string") {
          blocks.push({ type: "text", text: msg.content });
        } else if (msg.content != null) {
          blocks.push({ type: "text", text: JSON.stringify(msg.content) });
        }
        if (blocks.length === 0) {
          blocks.push({ type: "text", text: "" });
        }
        const role = (typeof msg.role === "string" ? msg.role : "user") as
          | "user"
          | "assistant"
          | "tool";
        msgs.push(createMsgEntry(role, blocks));
      }
    }
  }
  return {
    provider: "unknown",
    inputWarning,
    model:
      isRecord(reqBody) && typeof reqBody.model === "string"
        ? reqBody.model
        : null,
    inputMessageCount: msgs.length,
    msgs,
    usage: null,
    stream: false,
  };
}

function parseSSEMessagesWithUsage(provider: string, raw: string) {
  if (provider === "anthropic") return sseAnthropicParse(raw);
  if (provider === "openai-responses") return sseOpenaiResponsesParse(raw);
  return sseOpenaiChatParse(raw);
}

function isSSEBody(body: unknown): body is string {
  return typeof body === "string" && /^[ \t]*data:/m.test(body);
}

function requestWarning(request: TraceRecord["request"]) {
  if (request.bodyWarning) return request.bodyWarning;
  // Older recorders read gzip bytes as UTF-8. Replacement characters have
  // already destroyed the original bytes, even if the response is intact.
  if (typeof request.body === "string" && request.body.startsWith("\x1f\ufffd\x08")) {
    return "Input unavailable. This recording saved a gzip request as text. The original request body cannot be recovered from the trace.";
  }
}

export function detectAndParse(record: TraceRecord): Conversation {
  const url = record.request.url;
  const reqBody = record.request.body;
  const resBody = record.response?.body;
  const inputWarning = requestWarning(record.request);

  const parser = findParser(url);
  if (!parser) return fallbackParse(reqBody, inputWarning);

  const reqParsed = parser.parseRequest(reqBody);

  let responseMsgs: Entry[] = [];
  let responseModel: string | null | undefined;
  let responseUsage = reqParsed.usage;

  // Streaming is also observable when the request is missing or damaged.
  const sse = isSSEBody(resBody);
  if (sse) {
    const sseResult = parseSSEMessagesWithUsage(parser.provider, resBody);
    responseMsgs = sseResult.messages;
    responseModel = sseResult.model;
    if (sseResult.usage) responseUsage = sseResult.usage;
  } else {
    const resParsed = parser.parseResponse(resBody);
    responseMsgs = resParsed.msgs ?? [];
    responseModel = resParsed.model;
    if (resParsed.usage) responseUsage = resParsed.usage;
  }

  const msgs = [...reqParsed.msgs, ...responseMsgs];

  return {
    provider: parser.provider,
    model: responseModel ?? reqParsed.model,
    sys: reqParsed.sys,
    tool: reqParsed.tool,
    inputMessageCount: reqParsed.msgs.length,
    inputWarning,
    msgs,
    usage: responseUsage,
    stream: sse || reqParsed.stream,
  };
}

export function detectProvider(url: string, _body?: unknown): string | null {
  const parser = findParser(url);
  return parser?.provider ?? null;
}

export function extractUsage(record: TraceRecord): Conversation["usage"] {
  return detectAndParse(record).usage;
}

export interface LatencyInfo {
  requestSentAt: number | null;
  firstTokenAt: number | null;
  lastTokenAt: number | null;
  ttft: number | null;
  tpot: number | null;
  totalDuration: number | null;
}

export function extractLatency(record: TraceRecord): LatencyInfo | null {
  if (record.firstTokenAt == null || record.lastTokenAt == null || record.requestSentAt == null) return null;
  return calculateLatency(record, detectAndParse(record).usage?.outputTokens);
}

export function calculateLatency(
  record: Pick<TraceRecord, "requestSentAt" | "firstTokenAt" | "lastTokenAt">,
  outputTokens?: number | null,
): LatencyInfo | null {
  if (
    record.requestSentAt === undefined ||
    record.firstTokenAt === undefined ||
    record.lastTokenAt === undefined
  ) {
    return null;
  }

  const ttft = record.firstTokenAt - record.requestSentAt;
  const totalDuration = record.lastTokenAt - record.requestSentAt;

  let tpot: number | null = null;
  if (typeof outputTokens === "number" && outputTokens > 0) {
    tpot = (record.lastTokenAt - record.firstTokenAt) / outputTokens;
  }

  return {
    requestSentAt: record.requestSentAt,
    firstTokenAt: record.firstTokenAt,
    lastTokenAt: record.lastTokenAt,
    ttft,
    tpot,
    totalDuration,
  };
}
