import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const run = promisify(execFile);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const core = "@opencode-trace/core";

// An isolated home with the workspace packages installed from their tarballs,
// the way a user gets them. Installing takes a while, so it happens once, on
// first use, and the home is removed when the process exits.
const home = mkdtempSync(join(tmpdir(), "trace-install-"));
const bin = join(home, "node_modules", ".bin");
const cwd = join(home, "project");
const traces = join(home, ".opencode-trace");
const config = join(home, ".config", "opencode");
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_STATE_HOME: join(home, ".local", "state"),
  OPENCODE_TRACE_DIR: traces,
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
};
const cli = (...args) => run(join(bin, "opencode-trace"), args, { cwd, env, timeout: 15_000 });
process.on("exit", () => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

let installing;
function installed() {
  installing ??= (async () => {
    const versions = await installPackages(home);
    mkdirSync(cwd);
    mkdirSync(config, { recursive: true });
    return versions;
  })();
  return installing;
}

async function installPackages(dir) {
  const npm = (...args) =>
    run(process.execPath, [process.env.npm_execpath, ...args], {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
    });
  const lock = json("package-lock.json").packages;
  const result = await npm(
    "pack",
    "--workspaces",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    dir,
  );
  const packages = JSON.parse(result.stdout);
  const versions = Object.fromEntries(packages.map((p) => [p.name, p.version]));
  for (const { name, version } of packages) {
    const path = "packages/" + name.split("/")[1];
    assert.equal(lock[path].version, version, name + " lockfile version");
    if (name !== core) {
      assert.equal(json(join(path, "package.json")).dependencies[core], versions[core], name);
      assert.equal(lock[path].dependencies[core], versions[core], name + " locked core");
    }
  }
  // A consumer install exposes missing dist files, exports and bin links hidden by workspaces.
  await npm(
    "install",
    "--prefix",
    dir,
    "--ignore-scripts",
    "--prefer-offline",
    "--no-audit",
    "--no-fund",
    ...packages.map((p) => join(dir, p.filename)),
  );
  return versions;
}

function model(file, requests) {
  return createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(req.headers["content-encoding"], "gzip");
      const body = JSON.parse(gunzipSync(Buffer.concat(chunks)));
      requests.push(body);
      const first = requests.length === 1;
      const delta = first
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_read",
                index: 0,
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ path: file }) },
              },
            ],
          }
        : { role: "assistant", content: "读完了" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (data) =>
        res.write(
          "data: " +
            JSON.stringify({
              id: "chatcmpl-" + requests.length,
              object: "chat.completion.chunk",
              model: "probe",
              created: Math.floor(Date.now() / 1000),
              ...data,
            }) +
            "\n\n",
        );
      send({ choices: [{ index: 0, delta, finish_reason: null }] });
      send({
        choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 25, completion_tokens: 6, total_tokens: 31 },
      });
      res.end("data: [DONE]\n\n");
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
}

test("installed packages capture a real OpenCode tool turn and agree on its export", async (t) => {
  let viewer;
  let closed;
  t.after(async () => {
    viewer?.kill();
    await closed;
  });
  const versions = await installed();
  assert.equal(
    (await cli("--version")).stdout.trim(),
    "@opencode-trace/cli " + versions["@opencode-trace/cli"],
  );
  assert.equal(
    (await cli("viewer", "--version")).stdout.trim(),
    "@opencode-trace/viewer " + versions["@opencode-trace/viewer"],
  );
  await cli("enable", "-g");

  const requests = [];
  const file = join(cwd, "probe.txt");
  writeFileSync(file, "蓝色月亮");
  const provider = model(file, requests);
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => {
    provider.close();
    provider.closeAllConnections();
  });
  writeFileSync(
    join(config, "opencode.json"),
    JSON.stringify({
      plugins: [
        join(import.meta.dirname, "gzip"),
        join(home, "node_modules", "@opencode-trace", "plugin"),
      ],
      provider: {
        lab: {
          name: "local",
          npm: "@ai-sdk/openai-compatible",
          options: {
            apiKey: "local-only",
            baseURL: "http://127.0.0.1:" + provider.address().port + "/v1",
          },
          models: { probe: { name: "probe", limit: { context: 65536, output: 1024 } } },
        },
      },
    }),
  );
  await run(
    "opencode",
    ["run", "--standalone", "-m", "lab/probe", "--title", "probe", "请读取 probe.txt"],
    { env, cwd, timeout: 60_000 },
  );
  assert.equal(requests.length, 2);
  assert.ok(
    requests[1].messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("蓝色月亮")),
  );
  const sessions = readdirSync(traces).filter((s) => s.startsWith("ses_"));
  assert.equal(sessions.length, 1);
  const [id] = sessions;

  viewer = spawn(join(bin, "opencode-trace-viewer"), ["--no-open", "--port", "0"], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 30_000,
  });
  closed = once(viewer, "close");
  const lines = createInterface({ input: viewer.stdout });
  const [line] = await Promise.race([
    once(lines, "line"),
    closed.then(() => {
      throw new Error("Viewer exited before reporting its address");
    }),
  ]);
  const url = new URL(line.match(/http:\/\/\S+/)[0]);
  assert.ok(Number(url.port) > 0);
  url.hostname = "127.0.0.1";
  const get = async (path) => {
    const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, path);
    return response;
  };
  const html = await (await get("/")).text();
  const js = html.match(/src="([^"]+\.js)"/)[1];
  assert.match((await get(js)).headers.get("content-type"), /javascript/);
  const session = async (path) => (await get("/api/sessions/" + id + path)).json();
  const { recordMeta: rows } = await session("/timeline");
  assert.equal(rows.length, 2);
  assert.match(rows[0].user, /请读取/);
  assert.ok(rows.every((row) => !row.inputWarning));
  assert.equal(rows[0].toolExecutions[0].name, "read");
  assert.match(rows[1].results[0], /蓝色月亮/);
  assert.equal(rows[1].assistant, "读完了");
  const attrs = await session("/records/1/genai");
  assert.ok(attrs["gen_ai.tool.definitions"].some((tool) => tool.name === "read"));
  const out = join(cwd, "trace.json");
  await cli("export", id, "-t", "otlp", "-o", out);
  const otlp = json(out);
  assert.deepEqual(await session("/otlp"), otlp);
  const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.filter((s) => s.name === "execute_tool read").length, 1);
});

// Every file under a directory with its bytes, and every directory, so a
// command can be shown to have changed nothing at all.
function snapshot(root) {
  const out = {};
  const walk = (dir, prefix) => {
    out[prefix] = "<dir>";
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path, prefix + name + "/");
      else out[prefix + name] = readFileSync(path, "utf8");
    }
  };
  walk(root, "");
  return out;
}

test("installed CLI rejects a value on a flag and leaves every record in place", async () => {
  await installed();
  // A value on a flag that takes none is a typo to reject, never a quiet
  // default: "--yes=false" must not confirm a deletion, and "--dry-run=true"
  // must not perform one.
  const record = (n) => ({
    id: n,
    requestAt: "2026-01-0" + n + "T00:00:00.000Z",
    responseAt: "2026-01-0" + n + "T00:00:01.000Z",
    request: { method: "POST", url: "http://x", headers: {}, body: null },
    response: { status: 200, statusText: "OK", headers: {}, body: null },
    error: null,
  });
  for (const id of ["ses_old", "ses_new"]) {
    mkdirSync(join(traces, id), { recursive: true });
    writeFileSync(
      join(traces, id, "metadata.json"),
      JSON.stringify({ sessionId: id, title: id, createdAt: "2026-01-01T00:00:00.000Z" }),
    );
    writeFileSync(join(traces, id, "1.json"), JSON.stringify(record(1)));
  }
  const local = join(cwd, ".opencode-trace");
  const before = { global: snapshot(traces), exists: existsSync(local) };
  const rejected = async (...args) => {
    await assert.rejects(cli(...args), (error) => {
      assert.notEqual(error.code, 0, args.join(" ") + " must fail");
      assert.match(error.stderr, /Error: .*--\S+ does not take a value/);
      return true;
    });
    assert.deepEqual(snapshot(traces), before.global, args.join(" "));
    assert.equal(existsSync(local), before.exists, args.join(" "));
  };
  await rejected("prune", "--keep-last", "1", "--yes=false");
  await rejected("delete", "ses_old", "--dry-run=true");
  await rejected("migrate", "ses_old", "--to", "local", "--dry-run=true");
  // The same command with the flags written properly does run. A preview may
  // mark sessions for the viewer to re-read (a `.generation` file), but it
  // must not add, remove or change any record or metadata file.
  await cli("prune", "--keep-last", "1", "--dry-run");
  const records = (tree) =>
    Object.fromEntries(
      Object.entries(tree).filter(([path]) => /(^|\/)\d+\.json$|metadata\.json$/.test(path)),
    );
  assert.deepEqual(records(snapshot(traces)), records(before.global));
  assert.equal(existsSync(local), before.exists);
});
