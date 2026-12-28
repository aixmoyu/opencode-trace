import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getTraceDir, store } from "@opencode-trace/core";
import { TracePlugin } from "./plugin-instance.js";
import { runTraceCommand } from "./commands.js";

describe("recording across host instances", () => {
  let root: string;
  let globalDir: string;
  let localDir: string;
  const instances: TracePlugin[] = [];
  async function start() {
    const instance = new TracePlugin({ globalDir, localDir });
    instances.push(instance);
    await instance.initStateManager();
    return instance;
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "trace-regression-"));
    globalDir = join(root, "global");
    localDir = join(root, "project");
  });
  afterEach(async () => {
    for (const instance of instances.splice(0)) await instance.stop();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const id = "ses_regression";
  const request = (text: string) =>
    new Request("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "x-opencode-session": id },
      body: JSON.stringify({
        messages: [{ role: "user", content: text }],
        stream: true,
      }),
    });
  const sse = (text: string) =>
    new Response("data: " + text + "\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  async function send(
    instance: TracePlugin,
    text: string,
    response = sse(text),
  ) {
    const res = await instance.tracedFetch(
      request(text),
      undefined,
      async () => response,
    );
    await res.text();
    await instance.flush();
  }
  function files(base: string) {
    const path = join(base, id);
    return existsSync(path)
      ? readdirSync(path).filter((f) => /^\d+\.json$/.test(f))
      : [];
  }
  function contents(base: string, seq: number) {
    return ["json", "sse", "parsed"].map((ext) =>
      readFileSync(join(base, id, seq + "." + ext), "utf8"),
    );
  }

  test("recovers from an exited lock owner and releases locks after an exception", async () => {
    const host = await start();
    const lock = join(globalDir, ".trace-lock");
    mkdirSync(lock);
    writeFileSync(
      join(lock, "2147483647-31c682a0-23a0-4221-ae05-66829b567acf"),
      "",
    );
    await expect(
      store.withStorageLocks([globalDir, localDir], () => {
        throw new Error("injected");
      }),
    ).rejects.toThrow("injected");
    expect(existsSync(lock)).toBe(false);
    mkdirSync(join(localDir, id));
    writeFileSync(join(localDir, id, "1.pending"), "2147483647");
    await send(host, "new");
    expect(files(globalDir)).toEqual(["1.json"]);
    await expect(
      store.exportSessionZip(id, { globalDir, localDir }),
    ).resolves.toBeInstanceOf(Buffer);
  });

  test("preserves previous JSON, SSE and cache during alternating and concurrent recording", async () => {
    const a = await start(),
      b = await start();
    await send(a, "first");
    const first = contents(globalDir, 1);
    await send(b, "second");
    const second = contents(globalDir, 2);
    await send(a, "third");
    await Promise.all([send(a, "four"), send(b, "five")]);
    expect(files(globalDir)).toHaveLength(5);
    expect(contents(globalDir, 1)).toEqual(first);
    expect(contents(globalDir, 2)).toEqual(second);
    expect(contents(globalDir, 3)[0]).toContain("third");
    expect(
      store.readTimelineIndex(id, { traceDir: globalDir }).map((r) => r.seq),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  test("uses external control and storage changes on the next request, then pins storage", async () => {
    const instance = await start();
    const config = (dir: string, enabled: boolean, storage = "global") =>
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          global_trace_enabled: enabled,
          storage_preference: storage,
        }),
      );
    config(globalDir, false);
    config(localDir, false);
    await send(instance, "private");
    expect(files(globalDir)).toEqual([]);
    writeFileSync(join(localDir, "config.json"), "{");
    expect(instance.shouldRecord(id)).toBe(false);
    config(globalDir, true, "local");
    await send(instance, "local");
    config(globalDir, true);
    expect(runTraceCommand(instance, id, "on -s -d global")).toContain(
      "Cannot switch",
    );
    await send(instance, "still local");
    expect(files(localDir)).toHaveLength(2);
    expect(files(globalDir)).toEqual([]);
    config(globalDir, false);
    await send(instance, "private again");
    expect(files(localDir)).toHaveLength(2);
  });

  test("repairs a paused global scope with a mixed-case storage option", async () => {
    const instance = await start();
    const config = join(globalDir, "config.json");
    writeFileSync(config, "{");
    expect(runTraceCommand(instance, id, "on -d Local")).toContain("Trace enabled");
    expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({
      global_trace_enabled: true, storage_preference: "local",
    });
    expect(runTraceCommand(instance, id, "on -s -d GLOBAL")).toContain("storage: global");
  });

  test("validates all options before changing state and reports partial failure without paths", async () => {
    const instance = await start();
    const run = (text: string) => runTraceCommand(instance, id, text);
    run("off -g -l -s");
    for (const bad of [
      "on --sessoin",
      "on -d",
      "on -s --dir nowhere",
      "on -l -d local",
      "on -s -d local -d global",
      "on -s junk",
    ]) {
      expect(run(bad)).not.toContain("Trace enabled");
      expect(instance.shouldRecord(id)).toBe(false);
      expect(
        instance.getStateManager()!.getSessionStoragePreference(id),
      ).toBeNull();
    }
    run("on -g -l");
    mkdirSync(join(globalDir, "config.json.tmp"));
    const result = run("off -g -l");
    expect(result).toContain("Failed to save trace settings for: global");
    expect(result).toContain("Trace disabled (scope: local)");
    expect(result).toContain("RECORDING");
    expect(result).not.toContain(root);
    expect(instance.getScopeStatus(id)).toMatchObject({
      globalEnabled: true,
      localEnabled: false,
    });
  });

  test("uses both reconcilers and preserves both records on a legacy fallback collision", async () => {
    const first = await start();
    runTraceCommand(first, id, "on -s -d local");
    await send(first, "original");
    const original = contents(localDir, 1);
    const blocked = join(localDir, id, "2.json.tmp");
    mkdirSync(blocked);
    const res = await first.tracedFetch(
      request("blocked"),
      undefined,
      async () => sse("blocked"),
    );
    await res.text();
    await first.stop();
    rmSync(blocked, { recursive: true });
    const backupDir = join(localDir, "fallback");
    expect(readdirSync(backupDir)).toHaveLength(1);
    const next = await start();
    expect(contents(localDir, 2)[0]).toContain("blocked");
    const old = JSON.parse(original[0]);
    old.request.body.messages[0].content = "backup";
    old.response.body = "data: backup\n\n";
    writeFileSync(
      join(backupDir, id + "-1-1234.json"),
      JSON.stringify({ record: old }),
    );
    await next.flush();
    expect(contents(localDir, 1)).toEqual(original);
    expect(contents(localDir, 3)[1]).toBe(old.response.body);
    expect(JSON.parse(contents(localDir, 3)[0]).id).toBe(3);
    await send(next, "after restart");
    expect(files(localDir)).toHaveLength(4);
    expect(store.readTimelineIndex(id, { traceDir: localDir })).toHaveLength(4);
  });

  test("keeps JSON when SSE cannot be opened and skips SSE for JSON error responses", async () => {
    const instance = await start();
    mkdirSync(join(globalDir, id, "1.sse.tmp"), { recursive: true });
    await send(instance, "kept");
    const record = store.getRecord(id, 1, { traceDir: globalDir });
    expect(record?.response?.body).toBe("data: kept\n\n");
    expect(record?.captureWarning).toContain("open SSE");
    await send(
      instance,
      "json",
      new Response('{"error":"rate limited"}', {
        status: 429,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(existsSync(join(globalDir, id, "2.sse"))).toBe(false);
    expect(
      store.getRecord(id, 2, { traceDir: globalDir })?.response?.status,
    ).toBe(429);
  });

  test("closes and removes a truncated stream and records its error", async () => {
    const instance = await start();
    let first = true;
    const stream = new ReadableStream({
      pull(controller) {
        if (first)
          controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
        else controller.error(new Error("truncated"));
        first = false;
      },
    });
    const res = await instance.tracedFetch(
      request("cut"),
      undefined,
      async () =>
        new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    await expect(res.text()).rejects.toThrow("truncated");
    await instance.flush();
    expect(existsSync(join(globalDir, id, "1.sse.tmp"))).toBe(false);
    expect(existsSync(join(globalDir, id, "1.sse"))).toBe(false);
    expect(
      store.getRecord(id, 1, { traceDir: globalDir })?.error?.message,
    ).toContain("truncated");
  });

  test("the default plugin and the core path resolver honor OPENCODE_TRACE_DIR", async () => {
    vi.stubEnv("OPENCODE_TRACE_DIR", globalDir);
    expect(getTraceDir()).toBe(globalDir);
    const instance = new TracePlugin({ localDir });
    instances.push(instance);
    await instance.initStateManager();
    await send(instance, "custom");
    expect(files(globalDir)).toEqual(["1.json"]);
  });
  test.each(["global", "local"] as const)(
    "confirms %s backups before deleting and never restores them on restart",
    async (location) => {
      const first = await start();
      runTraceCommand(first, id, "on -s -d " + location);
      const base = location === "global" ? globalDir : localDir;
      const options = { traceDir: base, globalDir, localDir };
      await send(first, "one");
      const blocked = join(base, id, "2.json.tmp");
      mkdirSync(blocked);
      const response = await first.tracedFetch(
        request("two"),
        undefined,
        async () => sse("two"),
      );
      await response.text();
      await first.stop();
      rmSync(blocked, { recursive: true });
      const dir = join(base, "fallback");
      const unrelated = id + "-other-2-1234.json";
      writeFileSync(
        join(dir, unrelated),
        JSON.stringify({ record: JSON.parse(contents(base, 1)[0]) }),
      );
      await expect(store.exportSessionZip(id, options)).rejects.toThrow(
        /unrecovered fallback/,
      );
      const [member] = store.sessionMembers(id, options);
      expect(member.backups).toHaveLength(1);
      await expect(store.deleteSession(id, options)).rejects.toThrow(
        /tree changed/,
      );
      await store.deleteSession(id, {
        ...options,
        expectedIds: [id],
        expectedDirs: [base],
        expectedBackups: member.backups,
      });
      expect(readdirSync(dir)).toEqual([unrelated]);
      const next = await start();
      await next.flush();
      expect(files(base)).toEqual([]);
      expect(existsSync(join(base, id + "-other", "2.json"))).toBe(true);
    },
  );

  test("ignores incomplete and obsolete .storage markers and releases the location on deletion", async () => {
    const instance = await start();
    runTraceCommand(instance, id, "off -g -l -s");
    runTraceCommand(instance, id, "on -s -d local");
    const marker = join(globalDir, id, ".storage");
    writeFileSync(marker, "");
    await send(instance, "one");
    expect(files(localDir)).toEqual(["1.json"]);
    writeFileSync(marker, "local");
    await store.deleteSession(id, { traceDir: localDir, globalDir, localDir });
    expect(existsSync(marker)).toBe(false);
    expect(runTraceCommand(instance, id, "on -s -d global")).toContain(
      "Storage : global",
    );
    writeFileSync(marker, "local");
    await send(instance, "two");
    expect(files(globalDir)).toEqual(["1.json"]);
    expect(files(localDir)).toEqual([]);
  });

  test("a damaged live config pauses the affected scope across cold and warm hosts", async () => {
    const instance = await start();
    runTraceCommand(instance, id, "off -l -s");
    await send(instance, "on");
    const path = join(globalDir, "config.json");
    for (const value of ["{", "{}", '{"global_trace_enabled":"bad"}']) {
      writeFileSync(path, value);
      const cold = await start();
      for (const host of [instance, cold]) {
        expect(host.getScopeStatus(id)).toMatchObject({
          effectiveEnabled: false,
          globalError: expect.stringContaining("paused"),
        });
        await send(host, "never record");
      }
      expect(readFileSync(path, "utf8")).toBe(value);
    }
    expect(files(globalDir)).toHaveLength(1);
    writeFileSync(path, JSON.stringify({ global_trace_enabled: true }));
    expect(instance.getScopeStatus(id).globalError).toBeUndefined();
    await send(instance, "on again");
    expect(files(globalDir)).toHaveLength(2);
    writeFileSync(
      join(globalDir, id, "metadata.json"),
      JSON.stringify({ storage_preference: "nowhere" }),
    );
    expect(
      instance.getStateManager()!.getSessionStoragePreference(id),
    ).toBeNull();
  });
});
