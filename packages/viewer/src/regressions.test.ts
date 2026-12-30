/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import AdmZip from "adm-zip";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { store } from "@opencode-trace/core";
import { createViewer, type ViewerInstance } from "./server.js";

// Exercise the actual store and the HTTP contracts together.
describe("Viewer regression scenarios", () => {
  let traceDir: string;
  let viewer: ViewerInstance;

  beforeEach(() => {
    traceDir = mkdtempSync(join(tmpdir(), "viewer-regression-"));
  });

  afterEach(async () => {
    await viewer?.close();
    rmSync(traceDir, { recursive: true, force: true });
  });

  function metadata(id: string, data: object, base = traceDir) {
    mkdirSync(join(base, id), { recursive: true });
    writeFileSync(
      join(base, id, "metadata.json"),
      JSON.stringify({ title: id, ...data }),
    );
  }

  function upload(zip: Buffer, strategy = "prompt") {
    return viewer.app!.inject({
      method: "POST",
      url: "/api/sessions/import",
      headers: {
        "content-type": "multipart/form-data; boundary=traceBoundary",
      },
      payload: Buffer.concat([
        Buffer.from(
          '--traceBoundary\r\nContent-Disposition: form-data; name="conflictStrategy"\r\n\r\n' +
            strategy +
            "\r\n" +
            '--traceBoundary\r\nContent-Disposition: form-data; name="file"; filename="trace.zip"\r\nContent-Type: application/zip\r\n\r\n',
        ),
        zip,
        Buffer.from("\r\n--traceBoundary--\r\n"),
      ]),
    });
  }

  function request(id = 1, status = 200) {
    return JSON.stringify({
      id,
      purpose: "chat",
      requestAt: "2026-01-02T03:04:05Z",
      responseAt:
        status === 200 ? "2026-01-02T03:04:06Z" : "2026-01-02T03:04:09Z",
      requestSentAt: 1000,
      firstTokenAt: 1120,
      lastTokenAt: 2100,
      request: {
        url: "https://api.openai.com/v1/chat/completions",
        method: "POST",
        headers: {},
        body: { model: "test", messages: [{ role: "user", content: "hello" }] },
      },
      response: {
        status,
        statusText: "test",
        headers: {},
        body: {
          choices: [{ message: { role: "assistant", content: "answer" } }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 15,
            total_tokens: 115,
          },
        },
      },
      error: null,
    });
  }

  it("replaces empty v3 gzip parses with streamed replies and warns about the unavailable input", async () => {
    const id = "old_gzip";
    metadata(id, {});
    const dir = join(traceDir, id);
    const raw = JSON.parse(request());
    raw.request.headers = { "content-encoding": "gzip" };
    raw.request.body = "\x1f\ufffd\x08\x00";
    raw.response.headers = { "content-type": "text/event-stream" };
    raw.response.body =
      'data: {"model":"local","choices":[{"delta":{"content":"已完成"}}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":6}}\n\ndata: [DONE]\n\n';
    const source = JSON.stringify(raw);
    writeFileSync(join(dir, "1.json"), source);
    writeFileSync(join(dir, "1.parsed"), JSON.stringify({ _pcv: "3", msgs: [], usage: null, stream: false }));
    viewer = await createViewer({ traceDir, noListen: true });
    const get = async (suffix: string) =>
      (await viewer.app!.inject("/api/sessions/" + id + suffix)).json();
    const summary = { model: "local", assistant: "已完成", inputTokens: 17, outputTokens: 6, inputWarning: expect.stringContaining("gzip") };
    expect((await get("/timeline")).recordMeta[0]).toMatchObject(summary);
    await vi.waitFor(() => {
      const index = JSON.parse(readFileSync(join(dir, "timeline.ndjson"), "utf8"));
      expect(index).toMatchObject({ model: "local", inputTokens: 17, outputTokens: 6 });
    });
    expect((await get("/timeline")).recordMeta[0]).toMatchObject(summary);
    await vi.waitFor(() =>
      expect(store.getCachedParsed(id, 1, { traceDir })).toMatchObject({ stream: true, inputMessageCount: 0 }),
    );
    const attrs = await get("/records/1/genai");
    expect(attrs["gen_ai.input.messages"]).toEqual([]);
    expect(attrs["gen_ai.output.messages"][0].parts[0].content).toBe("已完成");
    expect(attrs["opencode_trace.input_warning"]).toContain("gzip");
    expect(readFileSync(join(dir, "1.json"), "utf8")).toBe(source);
  });

  it("joins observed executions on cold and cached timelines and preserves them in renamed ZIP and OTLP exports", async () => {
    const id = "tool_trace";
    metadata(id, {});
    const raw = JSON.parse(request());
    raw.response.body.choices[0].message.tool_calls = ["a", "b", "unknown"].map(
      (call) => ({
        id: call,
        type: "function",
        function: { name: "read", arguments: "{}" },
      }),
    );
    writeFileSync(join(traceDir, id, "1.json"), JSON.stringify(raw));
    const start = Date.parse(raw.responseAt);
    const slow = {
      name: "read",
      callId: "a",
      start,
      end: start + 5200,
      failed: false,
    };
    const fast = {
      name: "read",
      callId: "b",
      start: start + 40,
      end: start + 440,
      failed: true,
    };
    const file = join(traceDir, id, store.TOOL_SPANS_FILE);
    writeFileSync(file, "{incomplete\n");
    await store.withStorageLocks([traceDir], () => {
      store.appendToolExecution(id, traceDir, fast);
      store.appendToolExecution(id, traceDir, slow);
      store.appendToolExecution(id, traceDir, { ...slow, callId: "unrelated", end: slow.end + 50000 });
    });
    viewer = await createViewer({ traceDir, noListen: true });
    const timeline = async (session: string) =>
      (
        await viewer.app!.inject("/api/sessions/" + session + "/timeline")
      ).json().recordMeta[0];
    const stats = async () =>
      (await viewer.app!.inject("/api/sessions/" + id + "/metadata")).json().durationStats;
    const expectedStats = {
      wallTime: slow.end - Date.parse(raw.requestAt),
      totalRequestDuration: start - Date.parse(raw.requestAt),
    };
    expect(await stats()).toMatchObject(expectedStats);
    const expected = [slow, fast, null];
    expect((await timeline(id)).toolExecutions).toEqual(expected);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await timeline(id)).toolExecutions).toEqual(expected);
    expect(await stats()).toMatchObject(expectedStats);
    const archive = await post(id + "/export");
    expect(archive.statusCode).toBe(200);
    const restored = (await upload(archive.rawPayload, "rename")).json()
      .importedSessions[0].newId;
    expect((await timeline(restored)).toolExecutions).toEqual(expected);
    const data = (
      await viewer.app!.inject("/api/sessions/" + restored + "/otlp")
    ).json();
    const spans = data.resourceSpans[0].scopeSpans[0].spans;
    expect(spans.map((s: { name: string }) => s.name)).toEqual([
      "session",
      "chat test",
      "execute_tool read",
      "execute_tool read",
    ]);
    expect(spans[0].endTimeUnixNano).toBe(String(BigInt(slow.end) * 1000000n));
    expect(spans[2].parentSpanId).toBe(spans[0].spanId);
    expect(spans[2].attributes).toContainEqual({
      key: "gen_ai.conversation.id",
      value: { stringValue: restored },
    });
    expect(spans[3].status.code).toBe(2);
    expect(spans[3].attributes).toContainEqual({
      key: "gen_ai.tool.call.id",
      value: { stringValue: "b" },
    });
  });

  function post(route: string, payload: object = {}) {
    return viewer.app!.inject({
      method: "POST",
      url: "/api/sessions/" + route,
      payload,
    });
  }

  async function confirmDeletion(id: string) {
    const preview = await post("deletion-plan", { sessionIds: [id] });
    expect(preview.statusCode).toBe(200);
    const result = await post(id + "/delete", preview.json());
    expect(result.statusCode).toBe(200);
  }

  it("requires a complete deletion plan before removing any selected session", async () => {
    metadata("a", {});
    metadata("b", {});
    viewer = await createViewer({ traceDir, noListen: true });
    const plan = (await post("deletion-plan", { sessionIds: ["a"] })).json();
    expect((await viewer.app!.inject({ method: "POST", url: "/api/sessions/a/delete" })).statusCode).toBe(400);
    expect((await post("a/delete", {})).statusCode).toBe(400);
    expect((await post("b/delete", plan)).statusCode).toBe(400);
    expect((await post("batch-delete", { sessionIds: ["a", "b"], ...plan })).statusCode).toBe(400);
    expect((await post("a/delete", { plans: [{ ...plan.plans[0], revisions: [] }] })).statusCode).toBe(400);
    for (const id of ["a", "b"]) expect(existsSync(join(traceDir, id))).toBe(true);
  });

  it("refuses an old plan after deletion and recreation, even for identical bytes and names", async () => {
    const id = "reused";
    const write = () => {
      metadata(id, {});
      writeFileSync(join(traceDir, id, "1.json"), request());
    };
    write();
    viewer = await createViewer({ traceDir, noListen: true });
    const preview = async () =>
      (await post("deletion-plan", { sessionIds: [id] })).json();
    const old = await preview();
    const archive = new AdmZip((await post(id + "/export")).rawPayload);
    expect(archive.getEntries().some((e) => e.name === ".generation")).toBe(
      false,
    );
    await confirmDeletion(id);
    write();
    expect((await post(id + "/delete", old)).statusCode).toBe(409);
    const next = await preview();
    expect(next.plans[0].revisions).not.toEqual(old.plans[0].revisions);
    const batch = await post("batch-delete", { sessionIds: [id], ...old });
    expect(batch.json().deleted).toEqual([]);
    expect(batch.json().errors[0].error).toMatch(/tree changed/);
    delete old.plans[0].revisions;
    expect((await post(id + "/delete", old)).statusCode).toBe(400);
    expect(readFileSync(join(traceDir, id, "1.json"), "utf8")).toBe(request());
    expect((await post(id + "/delete", next)).statusCode).toBe(200);
  });

  it("rechecks all members, including new data and edits in a child, without invalidating on cache rebuild", async () => {
    const localDir = join(traceDir, ".project");
    metadata("root", { subSessions: ["child"] });
    metadata("child", { parentID: "root" }, localDir);
    const dir = join(localDir, "child");
    writeFileSync(join(dir, "1.json"), request());
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    const preview = async () =>
      (await post("deletion-plan", { sessionIds: ["root"] })).json();
    const old = await preview();
    writeFileSync(join(dir, "2.json"), request(2));
    expect((await post("root/delete", old)).statusCode).toBe(409);
    const second = await preview();
    writeFileSync(join(dir, "1.json"), request(1, 500));
    expect((await post("root/delete", second)).statusCode).toBe(409);
    expect(existsSync(join(traceDir, "root"))).toBe(true);
    expect(existsSync(join(dir, "2.json"))).toBe(true);
    const fresh = await preview();
    writeFileSync(join(dir, "1.parsed"), "{}");
    writeFileSync(join(dir, "timeline.ndjson"), "");
    expect((await post("root/delete", fresh)).statusCode).toBe(200);
  });

  it.each(["exited", "unknown"])(
    "preserves %s unfinished writes outside the deleted tree only after confirmation",
    async (reason) => {
      const id = "crash";
      metadata(id, {});
      const dir = join(traceDir, id);
      const marker = join(dir, "2.pending");
      const part = join(dir, "2.sse.tmp");
      for (const seq of [1, 3])
        writeFileSync(join(dir, seq + ".json"), request(seq));
      const owner = reason === "exited" ? "2147483647" : "";
      writeFileSync(marker, owner);
      if (owner) writeFileSync(part, "data: partial\n\n");
      viewer = await createViewer({ traceDir, noListen: true });
      const plan = () => post("deletion-plan", { sessionIds: [id] });
      const zip = () => post(id + "/export");
      const before = await zip();
      expect(before.statusCode).toBe(409);
      const { recovery } = before.json();
      expect(recovery).toMatchObject({ sessionId: id, reason });
      expect((await plan()).json().recovery).toEqual(recovery);
      expect(existsSync(marker)).toBe(true);
      const quarantine = (revision: string) =>
        post(id + "/quarantine", { revision });
      writeFileSync(marker, String(process.pid));
      expect((await quarantine(recovery.revision)).statusCode).toBe(409);
      expect((await plan()).json().recovery).toBeUndefined();
      writeFileSync(marker, owner);
      const backup = join(traceDir, "fallback");
      mkdirSync(backup);
      writeFileSync(join(backup, "crash-2-123.json"), request(2));
      expect((await quarantine(recovery.revision)).statusCode).toBe(409);
      expect((await plan()).json().recovery).toBeUndefined();
      rmSync(join(backup, "crash-2-123.json"));
      const latest = (await plan()).json().recovery;
      const done = await quarantine(latest.revision);
      expect(done.statusCode).toBe(200);
      expect((await quarantine(latest.revision)).statusCode).toBe(409);
      const { destination } = done.json();
      const exported = await zip();
      expect(exported.statusCode).toBe(200);
      const archive = new AdmZip(exported.rawPayload);
      expect(
        archive
          .getEntries()
          .map((e) => e.name)
          .filter((f) => /^\d+\.json$/.test(f))
          .sort(),
      ).toEqual(["1.json", "3.json"]);
      await confirmDeletion(id);
      expect((await viewer.app!.inject("/api/sessions")).json()).toEqual([]);
      expect(readFileSync(join(destination, "2.pending"), "utf8")).toBe(owner);
      if (owner)
        expect(readFileSync(join(destination, "2.sse.tmp"), "utf8")).toBe(
          "data: partial\n\n",
        );
    },
  );

  it("confirms all abandoned files together and rechecks each owner before quarantine", async () => {
    metadata("multi", {});
    const dir = join(traceDir, "multi");
    writeFileSync(join(dir, "1.pending"), "");
    writeFileSync(join(dir, "2.pending"), "2147483647");
    writeFileSync(join(dir, "2.json.tmp"), "partial");
    viewer = await createViewer({ traceDir, noListen: true });
    const preview = async () => (await post("multi/export")).json().recovery;
    const plan = await preview();
    expect(plan.reason).toBe("unknown");
    expect(plan.files).toEqual(["2.json.tmp", "1.pending", "2.pending"]);
    writeFileSync(join(dir, "2.pending"), String(process.pid));
    expect(await preview()).toBeUndefined();
    expect((await post("multi/quarantine", plan)).statusCode).toBe(409);
    expect(existsSync(join(dir, "1.pending"))).toBe(true);
    writeFileSync(join(dir, "2.pending"), "2147483647");
    const done = await post("multi/quarantine", await preview());
    expect(done.statusCode).toBe(200);
    for (const name of plan.files) {
      expect(existsSync(join(done.json().destination, name))).toBe(true);
      expect(existsSync(join(dir, name))).toBe(false);
    }
    expect((await post("multi/export")).statusCode).toBe(200);
  });

  it("reclaims only an exited recorder's abandoned reservation and keeps the original sequence numbers", async () => {
    metadata("interrupted", {});
    const dir = join(traceDir, "interrupted");
    const marker = join(dir, "2.pending");
    writeFileSync(join(dir, "1.json"), request());
    viewer = await createViewer({ traceDir, noListen: true });
    const child = spawn(
      process.execPath,
      [
        "-e",
        "process.on('message', () => process.exit(0)); process.send('ready')",
      ],
      { stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    const exit = once(child, "exit");
    const plan = () => post("deletion-plan", { sessionIds: ["interrupted"] });
    const archive = () => post("interrupted/export");
    try {
      await once(child, "message");
      writeFileSync(marker, String(child.pid));
      expect((await archive()).statusCode).toBe(409);
      expect((await plan()).statusCode).toBe(409);
      expect(existsSync(marker)).toBe(true);
    } finally {
      if (child.connected) child.send("exit");
      await exit;
    }
    writeFileSync(join(dir, "3.json"), request(3));
    const tmp = join(dir, "2.json.tmp");
    writeFileSync(tmp, "unfinished");
    expect((await plan()).statusCode).toBe(409);
    expect(existsSync(marker)).toBe(true);
    rmSync(tmp);
    mkdirSync(join(traceDir, "fallback"));
    const backup = join(traceDir, "fallback", "interrupted-2-123.json");
    writeFileSync(backup, request(2));
    expect((await plan()).statusCode).toBe(409);
    expect(existsSync(marker)).toBe(true);
    rmSync(backup);
    const response = await archive();
    expect(response.statusCode).toBe(200);
    const zip = new AdmZip(response.rawPayload);
    expect(
      zip
        .getEntries()
        .map((e) => e.entryName)
        .filter((name) => /\/\d+\.json$/.test(name))
        .sort(),
    ).toEqual(["sessions/interrupted/1.json", "sessions/interrupted/3.json"]);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(marker, String(child.pid));
    await confirmDeletion("interrupted");
    expect(existsSync(dir)).toBe(false);
  }, 15000);

  it.each(["", "unknown", "0"])(
    "leaves an uncertain reservation owner (%s) untouched",
    async (owner) => {
      metadata("unknown", {});
      const marker = join(traceDir, "unknown", "1.pending");
      writeFileSync(marker, owner);
      viewer = await createViewer({ traceDir, noListen: true });
      expect((await post("unknown/export")).statusCode).toBe(409);
      expect((await post("deletion-plan", { sessionIds: ["unknown"] })).statusCode).toBe(409);
      expect(readFileSync(marker, "utf8")).toBe(owner);
    },
  );

  it.each(["links", "storage"])(
    "cleans legacy %s placeholders and restores original names",
    async (kind) => {
      const localDir = join(traceDir, ".project");
      const id = "ses_main";
      const globalPath = join(traceDir, id);
      const localPath = join(localDir, id);
      mkdirSync(globalPath);
      mkdirSync(localPath, { recursive: true });
      if (kind === "links") {
        writeFileSync(join(globalPath, "1.json"), request());
        writeFileSync(
          join(localPath, "metadata.json"),
          JSON.stringify({ subSessions: ["ses_worker"] }),
        );
        metadata("ses_worker", { parentID: id }, localDir);
        writeFileSync(join(localDir, "ses_worker", "1.json"), request());
      } else {
        writeFileSync(join(globalPath, ".storage"), "local");
        writeFileSync(join(localPath, "1.json"), request());
      }
      viewer = await createViewer({
        globalDir: traceDir,
        localDir,
        noListen: true,
      });
      const response = await post(id + "/export");
      expect(response.statusCode).toBe(200);
      await confirmDeletion(id);
      for (const path of [globalPath, localPath, join(localDir, "ses_worker")])
        expect(existsSync(path)).toBe(false);
      expect((await viewer.app!.inject("/api/sessions/tree")).json()).toEqual(
        [],
      );
      if (kind === "storage") {
        // Existing users may already have empty directories from older deletions.
        mkdirSync(globalPath);
        mkdirSync(localPath);
      }
      const restored = (await upload(response.rawPayload)).json();
      expect(restored.status).toBe("success");
      expect(restored.importedSessions).toHaveLength(kind === "links" ? 2 : 1);
      expect(readFileSync(join(globalPath, "1.json"), "utf8")).toBe(request());
      expect((await upload(response.rawPayload)).json().status).toBe(
        "conflict",
      );
    },
  );

  it("prunes only the confirmed links from the other directory's settings", async () => {
    const localDir = join(traceDir, ".project");
    metadata("parent", {});
    writeFileSync(join(traceDir, "parent", "1.json"), request());
    metadata(
      "parent",
      { subSessions: ["child", "sibling"], trace_enabled: false, custom: 42 },
      localDir,
    );
    for (const id of ["child", "sibling"])
      metadata(id, { parentID: "parent" }, localDir);
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    await confirmDeletion("child");
    const shadow = () =>
      JSON.parse(
        readFileSync(join(localDir, "parent", "metadata.json"), "utf8"),
      );
    expect(shadow()).toMatchObject({
      subSessions: ["sibling"],
      trace_enabled: false,
      custom: 42,
    });
    await confirmDeletion("parent");
    expect(shadow()).toMatchObject({
      subSessions: [],
      trace_enabled: false,
      custom: 42,
    });
  });

  it("allows explicit cleanup of a stranded relationship-only parent, but never archives it as complete", async () => {
    mkdirSync(join(traceDir, "stub"));
    writeFileSync(
      join(traceDir, "stub", "metadata.json"),
      JSON.stringify({ subSessions: ["removed"] }),
    );
    viewer = await createViewer({ traceDir, noListen: true });
    expect((await post("stub/export")).statusCode).toBe(409);
    await confirmDeletion("stub");
    expect(existsSync(join(traceDir, "stub"))).toBe(false);
  });

  it("exports and deletes a recorded legacy parent without a long-deleted child", async () => {
    metadata("parent", { subSessions: ["gone", "live"], custom: 42 });
    metadata("live", { parentID: "parent" });
    writeFileSync(join(traceDir, "parent", "1.json"), request());
    viewer = await createViewer({ traceDir, noListen: true });
    expect(() => store.sessionMembers("parent", { traceDir })).toThrow("Missing child");
    const result = await post("parent/export");
    expect(result.statusCode).toBe(200);
    const path = join(traceDir, "parent", "metadata.json");
    expect(JSON.parse(readFileSync(path, "utf8")).subSessions).toEqual(["gone", "live"]);
    await confirmDeletion("parent");
    expect(existsSync(path)).toBe(false);
    expect((await upload(result.rawPayload)).json().status).toBe("success");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      subSessions: ["live"], custom: 42,
    });
    await store.deleteSession("parent", { globalDir: traceDir });
    expect(existsSync(path)).toBe(false);
  });

  it.each(["empty", "fallback", "conflicting"])("blocks cleanup if the other root has %s child data", async (kind) => {
    const localDir = join(traceDir, ".project");
    metadata("parent", { subSessions: ["gone"] });
    writeFileSync(join(traceDir, "parent", "1.json"), request());
    viewer = await createViewer({ globalDir: traceDir, localDir, noListen: true });
    const plan = (await post("deletion-plan", { sessionIds: ["parent"] })).json();
    expect(plan.plans[0].ids).toEqual(["parent"]);
    if (kind === "empty") mkdirSync(join(localDir, "gone"), { recursive: true });
    if (kind === "conflicting") metadata("gone", { parentID: "another" }, localDir);
    if (kind === "fallback") {
      mkdirSync(join(localDir, "fallback"), { recursive: true });
      writeFileSync(join(localDir, "fallback", "gone-1-123.json"), request());
    }
    expect((await post("parent/delete", plan)).statusCode).toBe(409);
    expect((await post("parent/export")).statusCode).toBe(409);
    expect(existsSync(join(traceDir, "parent", "1.json"))).toBe(true);
  });

  function makeZip(entries: Record<string, object>) {
    const zip = new AdmZip();
    const sessions = Object.keys(entries);
    zip.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify({
          sessions,
          mainSession: sessions[0],
          version: "1.0",
          exportedAt: new Date().toISOString(),
        }),
      ),
    );
    for (const [id, meta] of Object.entries(entries)) {
      zip.addFile(
        "sessions/" + id + "/metadata.json",
        Buffer.from(JSON.stringify(meta)),
      );
      zip.addFile("sessions/" + id + "/1.json", Buffer.from(request()));
    }
    return zip.toBuffer();
  }

  it("rejects self, implicit and mixed cycles before creating or overwriting sessions", async () => {
    viewer = await createViewer({ traceDir, noListen: true });
    const cycle = makeZip({ a: { parentID: "b" }, b: { parentID: "a" } });
    for (const zip of [
      makeZip({ a: { parentID: "a" } }),
      cycle,
      makeZip({
        a: { subSessions: ["b"], parentID: "c" },
        b: {},
        c: { parentID: "b" },
      }),
    ]) {
      const response = await upload(zip);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatch(/cyclic/);
      for (const id of ["a", "b", "c"])
        expect(existsSync(join(traceDir, id))).toBe(false);
    }
    metadata("a", { title: "original" });
    for (const strategy of ["rename", "overwrite"]) {
      expect((await upload(cycle, strategy)).statusCode).toBe(400);
      expect(store.readSessionMetadata("a", traceDir)?.title).toBe("original");
      expect(existsSync(join(traceDir, "a-imported"))).toBe(false);
      expect(existsSync(join(traceDir, "b"))).toBe(false);
    }
    expect((await upload(cycle, "skip")).json().importedSessions).toEqual([
      expect.objectContaining({ sessionId: "b" }),
    ]);
    expect(store.readSessionMetadata("b", traceDir)?.parentID).toBeUndefined();
    expect((await post("b/export")).statusCode).toBe(200);
    await confirmDeletion("b");
    expect(store.readSessionMetadata("a", traceDir)?.title).toBe("original");
  });

  it("distinguishes a missing parent from a parent in the other storage root", async () => {
    const localDir = join(traceDir, ".project");
    metadata("child", { parentID: "base" }, localDir);
    writeFileSync(join(localDir, "child", "1.json"), request());
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    const stats = async () =>
      (await viewer.app!.inject("/api/sessions/child/metadata")).json();
    expect(await stats()).toMatchObject({
      parentSession: "base",
      parentSessionAvailable: false,
    });
    metadata("base", {});
    writeFileSync(join(traceDir, "base", "1.json"), request());
    expect(await stats()).toMatchObject({
      parentSession: "base",
      parentSessionAvailable: true,
    });
  });

  it.each([false, true])(
    "round trips all four levels and confirms storage before deletion (mixed=%s)",
    async (mixed) => {
      const localDir = join(traceDir, ".project");
      const ids = ["root", "child", "leaf", "deep"];
      const dirs = ids.map((_, i) => (mixed && i % 2 ? localDir : traceDir));
      for (const [i, id] of ids.entries()) {
        // One edge only exists on the child.
        metadata(
          id,
          {
            parentID: ids[i - 1],
            subSessions: i === 0 || i === 2 ? [ids[i + 1]] : [],
          },
          dirs[i],
        );
        writeFileSync(join(dirs[i], id, "1.json"), request(1, 200 + i));
        writeFileSync(join(dirs[i], id, "1.sse"), "stream-" + id);
      }
      viewer = await createViewer({
        globalDir: traceDir,
        localDir,
        noListen: true,
      });
      const app = viewer.app!;
      const tree = (await app.inject("/api/sessions/tree")).json();
      expect(tree[0].children[0].children[0].children[0].id).toBe("deep");
      const plan = (
        await app.inject({
          method: "POST",
          url: "/api/sessions/deletion-plan",
          payload: { sessionIds: ["root"] },
        })
      ).json();
      expect(plan.plans[0]).toMatchObject({ ids, dirs });
      const zip = await app.inject({
        method: "POST",
        url: "/api/sessions/root/export",
      });
      expect(zip.statusCode).toBe(200);
      const url = "/api/sessions/root/delete";
      if (mixed) {
        expect((await app.inject({ method: "POST", url })).statusCode).toBe(
          400,
        );
        const stale = {
          plans: [{ ...plan.plans[0], dirs: ids.map(() => traceDir) }],
        };
        expect(
          (await app.inject({ method: "POST", url, payload: stale }))
            .statusCode,
        ).toBe(409);
      }
      expect(
        (await app.inject({ method: "POST", url, payload: plan })).statusCode,
      ).toBe(200);
      ids.forEach((id, i) => expect(existsSync(join(dirs[i], id))).toBe(false));
      const restored = await upload(zip.rawPayload);
      expect(
        restored
          .json()
          .importedSessions.map((s: { sessionId: string }) => s.sessionId),
      ).toEqual(ids);
      ids.forEach((id, i) => {
        expect(readFileSync(join(traceDir, id, "1.json"), "utf8")).toBe(
          request(1, 200 + i),
        );
        expect(readFileSync(join(traceDir, id, "1.sse"), "utf8")).toBe(
          "stream-" + id,
        );
      });
    },
  );

  it("rejects incomplete archives and deletion plans when a member is missing", async () => {
    metadata("root", { subSessions: ["missing"] });
    viewer = await createViewer({ traceDir, noListen: true });
    for (const url of [
      "/api/sessions/root/export",
      "/api/sessions/deletion-plan",
    ]) {
      const res = await viewer.app!.inject({
        method: "POST",
        url,
        payload: { sessionIds: ["root"] },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain("missing");
    }
    expect(existsSync(join(traceDir, "root"))).toBe(true);
  });

  it("detects import conflicts in project storage and finds a free name across both roots", async () => {
    const localDir = join(traceDir, ".project");
    for (const id of ["old", "old-imported"]) {
      metadata(id, {}, localDir);
      writeFileSync(join(localDir, id, "1.json"), request());
    }
    metadata("old-imported-2", {});
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    const app = viewer.app!;
    const zip = await app.inject({
      method: "POST",
      url: "/api/sessions/old/export",
    });
    expect((await upload(zip.rawPayload)).json().conflicts[0]).toMatchObject({
      sessionId: "old",
      existing: { requestCount: 1 },
    });
    expect(
      (await upload(zip.rawPayload, "skip")).json().importedSessions,
    ).toEqual([]);
    expect((await upload(zip.rawPayload, "overwrite")).statusCode).toBe(409);
    expect(
      (await upload(zip.rawPayload, "rename")).json().importedSessions[0].newId,
    ).toBe("old-imported-3");
    expect(existsSync(join(traceDir, "old"))).toBe(false);
    for (const id of ["old", "old-imported-3"]) {
      for (const suffix of ["?summary=1", "/timeline", "/metadata"]) {
        expect(
          (await app.inject("/api/sessions/" + id + suffix)).statusCode,
        ).toBe(200);
      }
    }
  });

  it("lists orphans and valid empty sessions, excludes control folders and prefers source metadata", async () => {
    const localDir = join(traceDir, ".project");
    metadata("orphan", { parentID: "gone" }, localDir);
    metadata("empty", {});
    metadata("real", { title: "control" }, localDir);
    metadata("real", { title: "recording" });
    for (const seq of [1, 2])
      writeFileSync(join(traceDir, "real", seq + ".json"), request(seq));
    for (const base of [traceDir, localDir]) {
      mkdirSync(join(base, "marker"));
      writeFileSync(join(base, "marker", ".storage"), "local");
      metadata("fallback", {}, base);
    }
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    const app = viewer.app!;
    for (const path of ["/api/sessions", "/api/sessions/tree"]) {
      const list = (await app.inject(path)).json();
      expect(list.map((s: { id: string }) => s.id).sort()).toEqual([
        "empty",
        "orphan",
        "real",
      ]);
      expect(list).toContainEqual(
        expect.objectContaining({
          id: "real",
          scope: "global",
          title: "recording",
          requestCount: 2,
        }),
      );
    }
    expect(
      (await app.inject("/api/sessions/real?summary=1")).json().records,
    ).toHaveLength(2);
    expect((await app.inject("/api/sessions/orphan/timeline")).statusCode).toBe(
      200,
    );
  });

  it("keeps latency on cold, warm and legacy indexes and refreshes an edited status and duration across restart", async () => {
    metadata("live", {});
    const dir = join(traceDir, "live");
    const file = join(dir, "3.json");
    const index = join(dir, "timeline.ndjson");
    writeFileSync(file, request(3));
    const get = async (suffix: string) =>
      (await viewer.app!.inject("/api/sessions/live" + suffix)).json();
    const metrics = async () => {
      const stats = (await get("/metadata")).latencyStats;
      expect(stats.avgTTFT).toBe(120);
      expect(stats.avgTPOT).toBeCloseTo(65.33, 2);
    };
    viewer = await createViewer({ traceDir, noListen: true });
    await metrics();
    await get("/timeline");
    await vi.waitFor(() =>
      expect(existsSync(index) && existsSync(join(dir, "3.parsed"))).toBe(true),
    );
    await metrics();
    const row = JSON.parse(readFileSync(index, "utf8"));
    expect(row.timing).toEqual({
      requestSentAt: 1000,
      firstTokenAt: 1120,
      lastTokenAt: 2100,
    });
    delete row.timing;
    writeFileSync(index, JSON.stringify(row));
    await metrics();
    expect((await get("?summary=1")).records[0].status).toBe(200);
    writeFileSync(file, request(3, 429));
    await vi.waitFor(
      async () => {
        expect((await get("?summary=1")).records[0]).toMatchObject({
          status: 429,
          totalDurationMs: 4000,
        });
        expect((await get("/records/3")).response.status).toBe(429);
      },
      { timeout: 10000 },
    );
    await get("/timeline");
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(index, "utf8")).status).toBe(429),
    );
    await viewer.close();
    viewer = await createViewer({ traceDir, noListen: true });
    expect((await get("?summary=1")).records[0]).toMatchObject({
      status: 429,
      totalDurationMs: 4000,
    });
    await metrics();
    await viewer.close();
    writeFileSync(file, request(3, 200));
    viewer = await createViewer({ traceDir, noListen: true });
    expect((await get("?summary=1")).records[0]).toMatchObject({
      status: 200,
      totalDurationMs: 1000,
    });
  }, 15000);

  it("restores independent trees and keeps local edits across repeated renames and deletes", async () => {
    metadata("parent", { parentID: null, subSessions: ["child"] });
    metadata("child", { sessionId: "child", parentID: "parent" });
    writeFileSync(join(traceDir, "child", "1.sse"), "original");
    const archive = await store.exportSessionZip("parent", { traceDir });
    viewer = await createViewer({ noListen: true, traceDir });
    expect((await upload(archive)).json().conflicts).toHaveLength(2);
    expect((await upload(archive, "skip")).json().importedSessions).toEqual([]);
    expect(
      (await upload(archive, "rename")).json().importedSessions,
    ).toHaveLength(2);
    const edited = join(traceDir, "child-imported", "1.sse");
    writeFileSync(edited, "LOCAL_EDIT");
    expect(
      (await upload(archive, "rename")).json().importedSessions,
    ).toHaveLength(2);
    for (const suffix of ["-imported", "-imported-2"]) {
      expect(
        store.readSessionMetadata("parent" + suffix, traceDir),
      ).toMatchObject({
        sessionId: "parent" + suffix,
        subSessions: ["child" + suffix],
      });
      expect(
        store.readSessionMetadata("child" + suffix, traceDir),
      ).toMatchObject({
        sessionId: "child" + suffix,
        parentID: "parent" + suffix,
      });
    }
    const app = viewer.app!;
    for (const id of ["parent-imported-2", "parent"]) {
      const plan = await app.inject({
        method: "POST",
        url: "/api/sessions/deletion-plan",
        payload: { sessionIds: [id] },
      });
      const child = id.replace("parent", "child");
      expect(plan.json().plans[0].ids).toEqual([id, child]);
      const deleted = await app.inject({
        method: "POST",
        url: "/api/sessions/" + id + "/delete",
        payload: plan.json(),
      });
      expect(deleted.statusCode).toBe(200);
      expect(existsSync(join(traceDir, child))).toBe(false);
      expect(readFileSync(edited, "utf8")).toBe("LOCAL_EDIT");
      if (id !== "parent")
        expect(readFileSync(join(traceDir, "child", "1.sse"), "utf8")).toBe(
          "original",
        );
    }
  });

  it("keeps the parent exportable after deleting a subtree", async () => {
    metadata("parent", { subSessions: ["child"], trace_enabled: true });
    metadata("child", { parentID: "parent" });
    await store.deleteSession("child", { traceDir });
    const parent = JSON.parse(
      readFileSync(join(traceDir, "parent", "metadata.json"), "utf8"),
    );
    expect(parent).toMatchObject({ subSessions: [], trace_enabled: true });
    await expect(
      store.exportSessionZip("parent", { traceDir }),
    ).resolves.toBeInstanceOf(Buffer);
  });

  it("refuses conflicting links and changed deletion plans before removing anything", async () => {
    metadata("parent", { subSessions: ["child"] });
    metadata("child", { parentID: "parent" });
    metadata("copy", { subSessions: ["child"] });
    viewer = await createViewer({ traceDir, noListen: true });
    const app = viewer.app!;
    expect(
      (await post("deletion-plan", { sessionIds: ["copy"] }))
        .statusCode,
    ).toBe(409);
    const plan = await app.inject({
      method: "POST",
      url: "/api/sessions/deletion-plan",
      payload: { sessionIds: ["parent"] },
    });
    metadata("new_child", { parentID: "parent" });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/sessions/parent/delete",
          payload: plan.json(),
        })
      ).statusCode,
    ).toBe(409);
    metadata("new_child", { sessionId: "child", parentID: "parent" });
    expect(
      (await post("parent/delete", plan.json()))
        .statusCode,
    ).toBe(409);
    for (const id of ["parent", "copy", "child", "new_child"])
      expect(existsSync(join(traceDir, id))).toBe(true);
  });

  it("persists both trace switch directions across reopening the viewer", async () => {
    const config = join(traceDir, "config.json");
    writeFileSync(
      config,
      JSON.stringify({ global_trace_enabled: false, schema_version: 1 }),
    );
    viewer = await createViewer({ traceDir, noListen: true });
    expect(
      (await viewer.app!.inject("/api/trace/status")).json().globalEnabled,
    ).toBe(false);
    for (const enabled of [true, false]) {
      const result = await viewer.app!.inject({
        method: "POST",
        url: "/api/trace/" + (enabled ? "enable" : "disable"),
      });
      expect(result.json()).toEqual({ success: true, globalEnabled: enabled });
      expect(
        JSON.parse(readFileSync(config, "utf8")).global_trace_enabled,
      ).toBe(enabled);
      await viewer.close();
      viewer = await createViewer({ traceDir, noListen: true });
      expect(
        (await viewer.app!.inject("/api/trace/status")).json().globalEnabled,
      ).toBe(enabled);
    }
  });

  it("supports authenticated API and ZIP requests without exposing the key in the page", async () => {
    metadata("empty", {
      trace_enabled: false,
      startedAt: new Date().toISOString(),
    });
    viewer = await createViewer({
      traceDir,
      noListen: true,
      apiKey: "viewer-test-key",
    });
    const app = viewer.app!;
    expect((await app.inject("/any-route")).body).not.toContain(
      "viewer-test-key",
    );
    expect((await app.inject("/api/events")).statusCode).toBe(401);
    expect((await app.inject("/api/trace/status")).statusCode).toBe(401);
    const login = await app.inject({
      method: "POST",
      url: "/api/auth",
      headers: { "x-api-key": "viewer-test-key" },
    });
    const cookie = String(login.headers["set-cookie"]);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toContain("viewer-test-key");
    const headers = { cookie: cookie.split(";")[0] };
    for (const path of ["timeline", "metadata"]) {
      expect(
        (await app.inject({ url: "/api/sessions/empty/" + path, headers }))
          .statusCode,
      ).toBe(200);
    }
    const zip = await app.inject({
      method: "POST",
      url: "/api/sessions/empty/export",
      headers,
    });
    expect(zip.headers["content-type"]).toBe("application/zip");
  });

  it("prefers local source records over global control metadata and refuses partial exports", async () => {
    const localDir = join(traceDir, "project", ".opencode-trace");
    const id = "ses_switched";
    metadata(id, { storage_preference: "local" });
    mkdirSync(join(localDir, id), { recursive: true });
    const record = JSON.stringify({
      id: 1,
      purpose: "chat",
      requestAt: "2026-01-01T00:00:00Z",
      responseAt: "2026-01-01T00:00:01Z",
      request: {
        url: "https://example.com",
        method: "POST",
        headers: {},
        body: null,
      },
      response: null,
      error: { message: "Timeout" },
    });
    writeFileSync(join(localDir, id, "1.json"), record);
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    const app = viewer.app!;
    const path = "/api/sessions/" + id;
    expect((await app.inject(path)).json().records).toHaveLength(1);
    writeFileSync(join(traceDir, id, "1.json"), record);
    expect((await app.inject(path)).statusCode).toBe(409);
    const zip = await app.inject({ method: "POST", url: path + "/export" });
    expect(zip.statusCode).toBe(409);
    expect(zip.json().error).toContain("both global and project");
  });

  it("returns a client error for corrupt archives", async () => {
    viewer = await createViewer({ traceDir, noListen: true });
    const response = await upload(Buffer.from("not a zip"));
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/Invalid ZIP/);
  });

  it("recovers a partial index and discards a deleted record with a warm parsed cache", async () => {
    metadata("partial", {});
    const dir = join(traceDir, "partial");
    const index = join(dir, "timeline.ndjson");
    const url = "https://api.openai.com/v1/chat/completions";
    const requestAt = "2026-01-02T03:04:05Z";
    const lines = [1, 2, 3].map((id) => {
      writeFileSync(
        join(dir, id + ".json"),
        JSON.stringify({
          id,
          purpose: "chat",
          requestAt,
          responseAt: requestAt,
          request: {
            url,
            method: "POST",
            headers: {},
            body: {
              model: "test",
              messages: [{ role: "user", content: "hello" }],
            },
          },
          response: {
            status: 200,
            statusText: "OK",
            headers: {},
            body: {
              choices: [{ message: { role: "assistant", content: "answer" } }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 15,
                total_tokens: 115,
              },
            },
          },
          error: null,
        }),
      );
      return id === 2
        ? "broken"
        : JSON.stringify({ seq: id, requestAt, url, status: 0 });
    });
    writeFileSync(index, lines.join("\n"));
    viewer = await createViewer({ traceDir, noListen: true });
    const app = viewer.app!;
    const ids = async () =>
      (await app.inject("/api/sessions/partial/timeline"))
        .json()
        .recordMeta.map((r: { id: number }) => r.id);
    const tokens = async () =>
      (await app.inject("/api/sessions/partial/metadata")).json().tokenUsage
        .totalTokens;
    expect(await ids()).toEqual([1, 2, 3]);
    expect(await tokens()).toBe(345);
    await vi.waitFor(() =>
      expect(readFileSync(index, "utf8")).not.toContain("broken"),
    );
    await app.inject("/api/sessions/partial/records/3/parsed");
    await vi.waitFor(() =>
      expect(store.getCachedParsed("partial", 3, { traceDir })).toBeTruthy(),
    );
    rmSync(join(dir, "3.json"));
    expect(store.getCachedParsed("partial", 3, { traceDir })).toBeNull();
    await vi.waitFor(
      () => {
        expect(existsSync(join(dir, "3.parsed"))).toBe(false);
        expect(readFileSync(index, "utf8").trim().split("\n")).toHaveLength(2);
      },
      { timeout: 10000 },
    );
    expect(await ids()).toEqual([1, 2]);
    expect(await tokens()).toBe(230);
  }, 15000);
  it("lists only matching backups, rejects stale plans and excludes in-flight writes", async () => {
    metadata("important", {});
    writeFileSync(join(traceDir, "important", "1.json"), request());
    const dir = join(traceDir, "fallback");
    mkdirSync(dir);
    const backup = "important-2-123.json";
    const other = "important-sub-4-123.json";
    for (const name of [backup, other])
      writeFileSync(join(dir, name), request(2));
    viewer = await createViewer({ traceDir, noListen: true });
    const post = (route: string, payload: object) =>
      viewer.app!.inject({
        method: "POST",
        url: "/api/sessions/" + route,
        payload,
      });
    const plan = async () =>
      (await post("deletion-plan", { sessionIds: ["important"] })).json();
    const before = await plan();
    expect(before.plans[0].backups).toEqual([backup]);
    expect((await post("important/export", {})).statusCode).toBe(409);
    expect((await post("important/delete", {})).statusCode).toBe(400);
    const marker = join(traceDir, "important", "3.pending");
    writeFileSync(marker, String(process.pid));
    expect((await post("important/delete", before)).statusCode).toBe(409);
    rmSync(marker);
    writeFileSync(join(dir, "important-3-234.json"), request(3));
    expect((await post("important/delete", before)).statusCode).toBe(409);
    expect((await post("important/delete", await plan())).statusCode).toBe(200);
    expect(existsSync(join(traceDir, "important"))).toBe(false);
    expect(readdirSync(dir)).toEqual([other]);
  });

  it("reports damaged settings without silently enabling a scope", async () => {
    const localDir = join(traceDir, ".project");
    mkdirSync(localDir);
    viewer = await createViewer({
      globalDir: traceDir,
      localDir,
      noListen: true,
    });
    const read = async () =>
      (await viewer.app!.inject("/api/trace/status")).json();
    expect((await read()).globalEnabled).toBe(true);
    writeFileSync(join(traceDir, "config.json"), "{");
    writeFileSync(join(localDir, "config.json"), "{}");
    expect(await read()).toMatchObject({
      globalEnabled: false,
      configError: expect.stringContaining("paused"),
      localConfigError: expect.stringContaining("paused"),
    });
    for (const dir of [traceDir, localDir])
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ global_trace_enabled: false }),
      );
    expect(await read()).toEqual({ globalEnabled: false });
  });
});
