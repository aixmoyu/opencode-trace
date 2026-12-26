import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { store } from "@opencode-trace/core";
import entry from "./trace.js";

let base: string;
let root: string;
let stop: () => Promise<void>;
const hooks: Record<string, (event: any) => Promise<void>> = {};
const sessionID = "ses_retry";
type Terminal = { type: string; data: { sessionID: string }; created: number };
let terminal: (event: Terminal) => void;

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "v2-lifecycle-"));
  root = join(base, "global");
  vi.stubEnv("OPENCODE_TRACE_DIR", root);
  const event = new Promise<Terminal>((resolve) => {
    terminal = resolve;
  });
  stop = await entry.setup({
    location: { directory: base },
    event: {
      async *subscribe() {
        yield await event;
      },
    },
    session: {
      hook(key: string, fn: (typeof hooks)[string]) {
        hooks[key] = fn;
      },
      async get() {
        return {
          title: "test",
          location: { directory: base },
          time: { created: 1 },
        };
      },
    },
    command: { transform() {} },
    tool: { transform() {} },
  } as unknown as Parameters<typeof entry.setup>[0]);
});
async function flushAndStop() {
  await stop();
  stop = async () => {};
}

afterEach(async () => {
  await flushAndStop();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

async function begin(
  kind = "primary",
  controller = new AbortController(),
  session = sessionID,
) {
  const request = new Request("https://example.test/v1/chat/completions", {
    method: "POST",
    signal: controller.signal,
    body: JSON.stringify({ model: "test", messages: [] }),
  });
  const event = { request, sessionID: session, kind };
  await hooks["http.request"](event);
  return event;
}
async function respond(event: Awaited<ReturnType<typeof begin>>, text: string) {
  const response = Response.json({ text });
  await hooks["http.response"]({ ...event, response });
}
const path = (name: string) => join(root, sessionID, name);

it("keeps slow requests independent of a retry and retires only unclaimed model reservations at idle", async () => {
  const lost = await begin();
  const slow = await begin("title");
  const retry = await begin();
  await respond(retry, "retry");
  expect(existsSync(path("1.pending"))).toBe(true);
  await hooks["experimental.idle"]({ sessionID });
  expect(existsSync(path("1.pending"))).toBe(false);
  expect(existsSync(path("2.pending"))).toBe(true);
  await expect(
    store.exportSessionZip(sessionID, { traceDir: root }),
  ).rejects.toThrow(/progress/);
  await respond(lost, "late");
  await respond(slow, "title");
  await vi.waitFor(
    () =>
      expect(
        [2, 3].every(
          (n) =>
            existsSync(path(n + ".json")) && !existsSync(path(n + ".pending")),
        ),
      ).toBe(true),
    { timeout: 10000 },
  );
  await expect(
    store.exportSessionZip(sessionID, { traceDir: root }),
  ).resolves.toBeInstanceOf(Buffer);
  expect(existsSync(path("1.json"))).toBe(false);
  expect(readFileSync(path("2.json"), "utf8")).toContain("title");
}, 15000);

it("aborts only the exact pre-header request and ignores a late response after sequence reuse", async () => {
  const slow = await begin();
  const controller = new AbortController();
  const aborted = await begin("primary", controller);
  controller.abort();
  expect(existsSync(path("1.pending"))).toBe(true);
  expect(existsSync(path("2.pending"))).toBe(false);
  const current = await begin();
  await respond(aborted, "obsolete");
  expect(existsSync(path("2.pending"))).toBe(true);
  await respond(current, "current");
  await respond(slow, "slow");
  await flushAndStop();
  expect(readFileSync(path("2.json"), "utf8")).toContain("current");
  expect(readFileSync(path("1.json"), "utf8")).toContain("slow");
});

it("keeps an in-flight SSE write protected across idle and abort after headers", async () => {
  const signal = new AbortController();
  const request = await begin("primary", signal);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
  });
  const event = {
    ...request,
    response: new Response(body, {
      headers: { "Content-Type": "text/event-stream" },
    }),
  };
  await hooks["http.response"](event);
  signal.abort();
  await hooks["experimental.idle"]({ sessionID });
  const data = "data: [DONE]\n\n";
  try {
    expect(existsSync(path("1.pending"))).toBe(true);
    await expect(
      store.exportSessionZip(sessionID, { traceDir: root }),
    ).rejects.toThrow(/progress/);
  } finally {
    stream.enqueue(new TextEncoder().encode(data));
    stream.close();
  }
  await event.response.text();
  await flushAndStop();
  expect(existsSync(path("1.pending"))).toBe(false);
  expect(readFileSync(path("1.sse"), "utf8")).toBe(data);
});

it.each(["failed", "interrupted", "succeeded"])(
  "honors execution %s without clearing new or unrelated work",
  async (outcome) => {
    await begin();
    const ended = Date.now();
    await new Promise((r) => setTimeout(r, 10));
    await begin();
    await begin("primary", undefined, "ses_other");
    terminal({
      type: "session.execution." + outcome,
      data: { sessionID },
      created: ended,
    });
    await vi.waitFor(() => expect(existsSync(path("1.pending"))).toBe(false));
    expect(existsSync(path("2.pending"))).toBe(true);
    expect(existsSync(join(root, "ses_other", "1.pending"))).toBe(true);
  },
);

it.each(["title", "generate"])(
  "releases a disconnected %s and accepts a slow response only for its original recording",
  async (kind) => {
    const auxiliary = await begin(kind);
    await respond(await begin(), "answer");
    await hooks["experimental.idle"]({ sessionID });
    expect(existsSync(path("1.pending"))).toBe(true);
    terminal({
      type: "session.execution.succeeded",
      data: { sessionID },
      created: Date.now(),
    });
    await vi.waitFor(
      () => {
        expect(existsSync(path("2.json"))).toBe(true);
        expect(existsSync(path("2.pending"))).toBe(false);
        expect(existsSync(path("1.pending"))).toBe(false);
      },
      { timeout: 10000 },
    );
    await expect(
      store.exportSessionZip(sessionID, { traceDir: root }),
    ).resolves.toBeInstanceOf(Buffer);
    await expect(
      store.lockedSessionMembers(sessionID, { traceDir: root }, "delete"),
    ).resolves.toHaveLength(1);
    await respond(auxiliary, "late answer");
    await flushAndStop();
    expect(readFileSync(path("1.json"), "utf8")).toContain("late answer");
    expect(readFileSync(path("2.json"), "utf8")).toContain("answer");
  },
  15000,
);

it("drops a late title after the original session was deleted and recreated", async () => {
  const auxiliary = await begin("title");
  await respond(await begin(), "old");
  terminal({
    type: "session.execution.succeeded",
    data: { sessionID },
    created: Date.now(),
  });
  await vi.waitFor(
    () => {
      expect(existsSync(path("2.json"))).toBe(true);
      expect(
        existsSync(path("1.pending")) || existsSync(path("2.pending")),
      ).toBe(false);
    },
    { timeout: 10000 },
  );
  await store.deleteSession(sessionID, { traceDir: root });
  const next = await begin("title");
  await respond(auxiliary, "old title");
  await respond(next, "new title");
  await flushAndStop();
  expect(readFileSync(path("1.json"), "utf8")).toContain("new title");
  expect(existsSync(path("2.json"))).toBe(false);
}, 15000);
