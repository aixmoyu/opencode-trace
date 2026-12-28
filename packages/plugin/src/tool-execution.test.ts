import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { record, store } from "@opencode-trace/core";
import entry, { _getTestPlugin, _resetForTesting } from "./trace.js";

let root: string;
let globalDir: string;
let local: string;
const sessionID = "ses_tools";
const tool = "lookup";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "trace-tool-hooks-"));
  globalDir = join(root, "global");
  local = join(root, ".opencode-trace");
  vi.stubEnv("OPENCODE_TRACE_DIR", globalDir);
  mkdirSync(join(local, sessionID), { recursive: true });
  writeFileSync(join(local, sessionID, "1.json"), "{}");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await _getTestPlugin()?.stop();
  _resetForTesting();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test("V1 times before/after and failed parts without logging arguments or outputs", async () => {
  const hooks = await entry.server({
    directory: root,
    client: {},
  } as Parameters<typeof entry.server>[0]);
  const call = { sessionID, tool, callID: "a" };
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  await hooks["tool.execute.before"]!(call, { args: "private" });
  await hooks["tool.execute.before"]!({ ...call, callID: "b" }, { args: {} });
  now.mockReturnValue(1350);
  await hooks["tool.execute.after"]!(
    { ...call, args: "private" },
    { title: "", output: "private", metadata: {} },
  );
  await hooks.event!({
    event: {
      type: "message.part.updated",
      properties: {
        part: {
          ...call,
          type: "tool",
          id: "part",
          messageID: "msg",
          callID: "b",
          state: {
            status: "error",
            input: {},
            error: "private",
            time: { start: 1000, end: 1200 },
          },
        },
      },
    },
  });
  // A second completion must not emit a duplicate.
  await hooks["tool.execute.after"]!(
    { ...call, args: {} },
    { title: "", output: "", metadata: {} },
  );
  now.mockRestore();
  await _getTestPlugin()!.flush();
  expect(store.readToolExecutions(sessionID, local)).toEqual([
    { callId: "a", name: tool, start: 1000, end: 1350, failed: false },
    { callId: "b", name: tool, start: 1000, end: 1200, failed: true },
  ]);
  expect(
    readFileSync(join(local, sessionID, store.TOOL_SPANS_FILE), "utf8"),
  ).not.toContain("private");
  expect(readFileSync(join(local, sessionID, "1.json"), "utf8")).toBe("{}");
  expect(existsSync(join(globalDir, sessionID, store.TOOL_SPANS_FILE))).toBe(
    false,
  );
});

test("V2 matches parallel tools by session and id and ignores disabled or late callbacks", async () => {
  type Hook = (e: {
    id: string;
    sessionID: string;
    tool: string;
    status?: string;
    messageID?: string;
    codemode?: boolean;
  }) => Promise<void> | void;
  const hooks: Record<string, Hook> = {};
  const stop = await entry.setup({
    location: { directory: root },
    session: { hook: vi.fn() },
    command: { transform: vi.fn() },
    tool: {
      transform: vi.fn(),
      hook: (key: string, fn: Hook) => {
        hooks[key] = fn;
      },
    },
  } as unknown as Parameters<typeof entry.setup>[0]);
  try {
    const begin = hooks["execute.before"],
      end = hooks["execute.after"];
    const a = { id: "a", tool, sessionID },
      b = { ...a, id: "b" },
      other = { ...a, sessionID: "ses_other" };
    const now = vi.spyOn(Date, "now").mockReturnValue(2000);
    await begin(a);
    await begin(other);
    now.mockReturnValue(2100);
    await begin(b);
    now.mockReturnValue(2500);
    await end({ ...other, status: "completed" });
    await end({ ...b, status: "error" });
    now.mockReturnValue(2700);
    await end({ ...a, status: "completed" });
    now.mockRestore();
    expect(store.readToolExecutions(sessionID, local)).toEqual([
      { callId: "b", name: tool, start: 2100, end: 2500, failed: true },
      { callId: "a", name: tool, start: 2000, end: 2700, failed: false },
    ]);
    expect(existsSync(join(globalDir, other.sessionID))).toBe(false);
    record.setGlobalTraceEnabled(false, globalDir);
    record.setGlobalTraceEnabled(false, local);
    await begin(a);
    await end(a);
    expect(store.readToolExecutions(sessionID, local)).toHaveLength(2);
    record.setGlobalTraceEnabled(true, globalDir);
    const wrapper = {
      sessionID,
      tool: "execute",
      id: "outer",
      messageID: "msg",
      codemode: false,
    };
    const nested = { ...wrapper, tool: "read", id: "inner", codemode: true };
    await begin(wrapper);
    await begin(nested);
    await end(nested);
    await end(wrapper);
    expect(store.readToolExecutions(sessionID, local)[2]).toMatchObject({
      callId: "outer",
      children: [{ name: "read", callId: "inner" }],
    });
    await begin({ ...a, messageID: "old" });
    await begin(b);
    await begin(a);
    await store.deleteSession(sessionID, { traceDir: local });
    await end(a);
    expect(existsSync(join(local, sessionID))).toBe(false);
    mkdirSync(join(local, sessionID));
    writeFileSync(join(local, sessionID, "1.json"), "{}");
    await begin({ ...a, messageID: "new" });
    await end({ ...a, messageID: "old" });
    await end(b);
    expect(existsSync(join(local, sessionID, store.TOOL_SPANS_FILE))).toBe(
      false,
    );
    await end({ ...a, messageID: "new" });
    expect(
      store.readToolExecutions(sessionID, local).map((t) => t.callId),
    ).toEqual(["a"]);
  } finally {
    await stop();
  }
});
