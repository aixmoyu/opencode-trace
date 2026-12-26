import { describe, expect, it } from "vitest";
import { exportOtlp, genAiAttributes } from "./genai.js";
import { detectAndParse } from "../parse/index.js";
import { diffConversations } from "../query/index.js";
import type { TraceRecord } from "../types.js";

function exchange(input: unknown, output: unknown, path = "chat/completions"): TraceRecord {
  return {
    id: 1,
    purpose: "primary",
    requestAt: "2026-01-01T00:00:00.000Z",
    responseAt: "2026-01-01T00:00:00.123Z",
    request: {
      method: "POST",
      url: "https://api.deepseek.com/" + path + "?key=secret",
      headers: { authorization: "secret" },
      body: input,
    },
    response: { status: 200, statusText: "OK", headers: {}, body: output },
    error: null,
  };
}

describe("OpenTelemetry GenAI", () => {
  it("keeps replayed assistant messages on the input side and parses CRLF streams", () => {
    const rec = exchange(
      {
        stream: true,
        model: "demo",
        messages: [
          { role: "system", content: "instructions" },
          {
            role: "assistant",
            tool_calls: [{ id: "a", function: { name: "read", arguments: '{"x":1}' } }],
          },
          { role: "tool", tool_call_id: "a", content: "done" },
        ],
      },
      [
        'data: {"choices":[{"delta":{"reasoning_content":"checking"}}]}',
        'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":8,"prompt_cache_hit_tokens":15}}',
        "data: [DONE]",
      ].join("\r\n\r\n"),
    );
    const attrs = genAiAttributes(rec);
    expect(attrs["gen_ai.input.messages"]).toEqual([
      {
        role: "assistant",
        parts: [{ type: "tool_call", name: "read", id: "a", arguments: { x: 1 } }],
      },
      { role: "tool", parts: [{ type: "tool_call_response", id: "a", response: "done" }] },
    ]);
    expect(attrs["gen_ai.system_instructions"]).toEqual([
      { type: "text", content: "instructions" },
    ]);
    expect(attrs["gen_ai.output.messages"]).toEqual([
      {
        role: "assistant",
        finish_reason: "stop",
        parts: [
          { type: "reasoning", content: "checking" },
          { type: "text", content: "answer" },
        ],
      },
    ]);
    expect(attrs["gen_ai.usage.cache_read.input_tokens"]).toBe(15);
    expect(attrs["gen_ai.usage.input_tokens"]).toBe(40);
  });

  it("correlates Responses API results by call_id even when an item has a separate ID", () => {
    const attrs = genAiAttributes(
      exchange(
        {
          input: [
            {
              type: "function_call",
              id: "item",
              call_id: "call",
              name: "read",
              arguments: "partial {",
            },
            { type: "function_call_output", call_id: "call", output: "ok" },
          ],
        },
        { output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] },
        "responses",
      ),
    );
    expect(attrs["gen_ai.input.messages"]).toMatchObject([
      { parts: [{ id: "call", arguments: "partial {" }] },
      { parts: [{ id: "call", response: "ok" }] },
    ]);
  });

  it("uses OTLP JSON wire types, stable IDs and no request headers or query strings", () => {
    const record = exchange({ model: "demo", messages: [{ role: "user", content: "hello" }] }, {});
    const failed = {
      ...record,
      id: 2,
      response: null,
      error: { message: "failed", stack: "secret" },
    };
    const data = exportOtlp("ses_1", [record, failed]);
    expect(JSON.stringify(data)).not.toContain("secret");
    const spans = data.resourceSpans[0].scopeSpans[0].spans.filter((s) => s.kind === 3);
    expect(spans).toHaveLength(2);
    expect(spans[0].traceId).toMatch(/^[a-f0-9]{32}$/);
    expect(spans[0].traceId).toBe(spans[1].traceId);
    expect(spans[0].spanId).toMatch(/^[a-f0-9]{16}$/);
    expect(spans[0].spanId).not.toBe(spans[1].spanId);
    expect(spans[1].status.code).toBe(2);
    expect(spans[0].endTimeUnixNano).toBe("1767225600123000000");
    expect(spans[0].attributes).toContainEqual({
      key: "http.response.status_code",
      value: { intValue: "200" },
    });
    expect(data).toEqual(exportOtlp("ses_1", [record, failed]));
  });

  it("keeps reused IDs and nested tool spans inside their original request range", () => {
    const first = exchange({ messages: [] }, { choices: [{ message: {
      role: "assistant", tool_calls: [{ id: "shared", function: { name: "execute", arguments: "{}" } }],
    } }] });
    const second = { ...first, id: 2, requestAt: "2026-01-01T00:00:02Z", responseAt: "2026-01-01T00:00:03Z" };
    const start = Date.parse(second.responseAt);
    const child = { name: "lookup", callId: "inner", start: start + 1, end: start + 9, failed: false };
    const tool = { name: "execute", callId: "shared", start, end: start + 20, failed: false, children: [child] };
    const selected = (id: number) => exportOtlp("session", [first, second], [tool], n => n === id)
      .resourceSpans[0].scopeSpans[0].spans;
    expect(selected(1)).toHaveLength(2);
    const spans = selected(2);
    expect(spans).toHaveLength(4);
    expect(spans[3]).toMatchObject({ name: "execute_tool lookup", parentSpanId: spans[2].spanId });
    expect(spans[0].endTimeUnixNano).toBe(spans[2].endTimeUnixNano);
  });

  it("detects suffix edits, same-name schema replacements and repeated messages", () => {
    const prefix = "x".repeat(120);
    const message = { role: "user", content: "same" };
    const parse = (type: string, count: number) =>
      detectAndParse(
        exchange(
          {
            tools: [{ function: { name: "find", parameters: { type } } }],
            messages: [{ role: "system", content: prefix + type }, ...Array(count).fill(message)],
          },
          {},
        ),
      );
    const { delta } = diffConversations(parse("string", 2), parse("number", 1), 2);
    expect(delta.sys?.removed).toHaveLength(1);
    expect(delta.sys?.added).toHaveLength(1);
    expect(delta.tool?.removed).toHaveLength(1);
    expect(delta.tool?.added).toHaveLength(1);
    expect(delta.msgs).toMatchObject([{ added: [], removed: [{ text: "same" }] }]);
  });
});
