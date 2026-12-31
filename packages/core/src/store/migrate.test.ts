import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { readFileSync, statSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSession, planMigration } from "./migrate.js";
import { sessionStorage } from "./location.js";
import { listSessionsFromBothDirsAsync } from "./read.js";
import { GENERATION } from "./revision.js";
import { safeRenameSync } from "../platform.js";

// Record moves are intercepted by path; every other rename (storage locks,
// metadata writes) stays real so the failure paths exercise the real rollback.
const platform = vi.hoisted(() => ({
  rename: undefined as undefined | ((src: string, dest: string) => void),
}));
vi.mock("../platform.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../platform.js")>();
  platform.rename = original.safeRenameSync;
  return { ...original, safeRenameSync: vi.fn(original.safeRenameSync) };
});

// Only the device probe passes { bigint: true }; every other stat stays real.
const real = vi.hoisted(() => ({
  statSync: undefined as unknown as typeof import("node:fs").statSync,
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  real.statSync = original.statSync;
  return { ...original, statSync: vi.fn(original.statSync) };
});

let globalDir: string;
let localDir: string;
let options: { globalDir: string; localDir: string };

function record(dir: string, id: string, seq: number) {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(
    join(dir, id, `${seq}.json`),
    JSON.stringify({
      id: seq,
      requestAt: `2026-01-0${seq}T00:00:00.000Z`,
      responseAt: `2026-01-0${seq}T00:00:01.000Z`,
      request: { url: "https://x", method: "POST" },
      response: null,
      purpose: "primary",
      error: null,
    }),
  );
}

function metadata(dir: string, id: string, data: Record<string, unknown>) {
  mkdirSync(join(dir, id), { recursive: true });
  const path = join(dir, id, "metadata.json");
  writeFileSync(path, JSON.stringify(data));
  return path;
}

const readMetadata = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function failRename(name: string) {
  vi.mocked(safeRenameSync).mockImplementation((src, dest) => {
    if (src.endsWith(join("ses_s", name)))
      throw Object.assign(new Error("Invalid cross-device link"), { code: "EXDEV" });
    platform.rename!(src, dest);
  });
}

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeEach(() => {
  globalDir = mkdtempSync(join(tmpdir(), "ot-migrate-g-"));
  localDir = mkdtempSync(join(tmpdir(), "ot-migrate-l-"));
  options = { globalDir: globalDir, localDir: localDir };
});

afterEach(() => {
  vi.mocked(safeRenameSync).mockImplementation((src, dest) => platform.rename!(src, dest));
  vi.mocked(statSync).mockImplementation((path, opts) => real.statSync(path, opts));
  rmSync(globalDir, { recursive: true, force: true });
  rmSync(localDir, { recursive: true, force: true });
});

describe("planMigration", () => {
  it("refuses a session that is not split", async () => {
    record(globalDir, "ses_g", 1);
    expect(() => planMigration("ses_g", "local", options)).toThrow(
      "Session ses_g is already stored in global storage. Nothing to migrate.",
    );
    expect(() => planMigration("ses_missing", "local", options)).toThrow(
      "Session not found: ses_missing",
    );
  });

  it("refuses when both directories are the same", () => {
    expect(() => planMigration("ses_x", "local", { globalDir, localDir: globalDir })).toThrow(
      "Global and project storage are the same directory",
    );
  });

  it("plans to move every source record that the target lacks", () => {
    record(globalDir, "ses_s", 1);
    record(globalDir, "ses_s", 3);
    record(localDir, "ses_s", 2);
    const plan = planMigration("ses_s", "local", options);
    expect(plan.source).toBe(globalDir);
    expect(plan.target).toBe(localDir);
    expect(plan.moves.map((m) => m.name)).toEqual(["1.json", "3.json"]);
    expect(plan.bytes).toBeGreaterThan(0);
  });

  it("treats a record present on both sides as a conflict", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 1);
    expect(() => planMigration("ses_s", "local", options)).toThrow(
      "Both storages hold ses_s/1.json",
    );
  });

  it("derived files never block a migration and are dropped from the source", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(globalDir, "ses_s", "metadata.json"), "{}");
    writeFileSync(join(globalDir, "ses_s", "timeline.ndjson"), "");
    writeFileSync(join(localDir, "ses_s", "metadata.json"), '{"sessionId":"ses_s"}');
    const plan = planMigration("ses_s", "local", options);
    expect(plan.moves.map((m) => m.name)).toEqual(["1.json"]);
    expect(plan.keptTarget).toEqual(["metadata.json", "timeline.ndjson"]);
    expect(plan.metadata).toEqual({ carried: [], conflicts: [] });
  });

  it("never treats the directory marker as a record", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(globalDir, "ses_s", GENERATION), "source-marker");
    writeFileSync(join(localDir, "ses_s", GENERATION), "target-marker");
    const plan = planMigration("ses_s", "local", options);
    expect(plan.moves.map((m) => m.name)).toEqual(["1.json"]);
    expect(plan.keptTarget).toEqual([GENERATION]);
  });

  it("reports differing metadata fields instead of dropping either side", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { sessionId: "ses_s", title: "Source title", folderPath: "/a" });
    metadata(localDir, "ses_s", { sessionId: "ses_s", title: "Target title" });
    const plan = planMigration("ses_s", "local", options);
    expect(plan.metadata).toEqual({
      carried: ["folderPath"],
      conflicts: [
        { field: "title", source: "Source title", target: "Target title", kept: "target" },
      ],
    });
  });

  it("unites subSessions lists instead of reporting a conflict", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { subSessions: ["child_b", "child_a"] });
    metadata(localDir, "ses_s", { subSessions: ["child_a"] });
    const plan = planMigration("ses_s", "local", options);
    expect(plan.metadata).toEqual({ carried: ["subSessions"], conflicts: [] });
  });

  it("refuses a metadata file that is not a JSON object or names another session", () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    const source = metadata(globalDir, "ses_s", { title: "Keep" });
    writeFileSync(source, "{not json");
    expect(() => planMigration("ses_s", "local", options)).toThrow(
      "Session ses_s metadata in " + globalDir + " is not a JSON object",
    );
    writeFileSync(source, "[]");
    expect(() => planMigration("ses_s", "local", options)).toThrow("is not a JSON object");
    writeFileSync(source, JSON.stringify({ sessionId: "ses_other" }));
    expect(() => planMigration("ses_s", "local", options)).toThrow(
      "Conflicting session metadata for ses_s in " + globalDir,
    );
    metadata(localDir, "ses_s", { sessionId: "ses_other" });
    writeFileSync(source, "{}");
    expect(() => planMigration("ses_s", "local", options)).toThrow(
      "Conflicting session metadata for ses_s in " + localDir,
    );
  });
});

describe("migrateSession", () => {
  it("merges the records into the target and clears the split", async () => {
    record(globalDir, "ses_s", 1);
    record(globalDir, "ses_s", 3);
    record(localDir, "ses_s", 2);
    writeFileSync(join(localDir, "ses_s", "timeline.ndjson"), "{}\n");
    expect(sessionStorage("ses_s", globalDir, localDir)).toBe("split");

    const result = await migrateSession("ses_s", "local", options);

    expect(result.moved).toEqual(["1.json", "3.json"]);
    expect(result.targetName).toBe("local");
    expect(sessionStorage("ses_s", globalDir, localDir)).toBe("local");
    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual(["1.json", "2.json", "3.json"]);
    expect(existsSync(join(globalDir, "ses_s"))).toBe(false);
  });

  it("merges into global storage and keeps the target metadata", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(globalDir, "ses_s", "metadata.json"), '{"title":"keep"}');
    writeFileSync(join(localDir, "ses_s", "metadata.json"), '{"title":"drop"}');
    await migrateSession("ses_s", "global", options);
    expect(readdirSync(join(globalDir, "ses_s")).sort()).toEqual([
      "1.json",
      "2.json",
      "metadata.json",
    ]);
    expect(readFileSync(join(globalDir, "ses_s", "metadata.json"), "utf8")).toBe(
      '{"title":"keep"}',
    );
    expect(existsSync(join(localDir, "ses_s"))).toBe(false);
  });

  it("carries source-only metadata, including the session switch, into the target", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", {
      sessionId: "ses_s",
      title: "Carried title",
      parentID: "ses_parent",
      trace_enabled: true,
    });

    const result = await migrateSession("ses_s", "local", options);

    expect(result.moved).toEqual(["1.json"]);
    expect(readMetadata(join(localDir, "ses_s", "metadata.json"))).toEqual({
      sessionId: "ses_s",
      title: "Carried title",
      parentID: "ses_parent",
      trace_enabled: true,
    });
    expect(sessionStorage("ses_s", globalDir, localDir)).toBe("local");
    // The switch is carried into the target and also kept in global storage,
    // where the plugin reads it.
    expect(readMetadata(join(globalDir, "ses_s", "metadata.json"))).toEqual({
      trace_enabled: true,
    });
  });

  it("proceeds with a metadata conflict and keeps the target value", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { sessionId: "ses_s", title: "Source title" });
    const target = metadata(localDir, "ses_s", { sessionId: "ses_s", title: "Target title" });

    await migrateSession("ses_s", "local", options);

    expect(readFileSync(target, "utf8")).toBe(
      JSON.stringify({ sessionId: "ses_s", title: "Target title" }),
    );
    expect(existsSync(join(globalDir, "ses_s"))).toBe(false);
  });

  it("unites subSessions from both sides", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { sessionId: "ses_s", subSessions: ["child_b", "child_a"] });
    metadata(localDir, "ses_s", { sessionId: "ses_s", subSessions: ["child_a"] });

    await migrateSession("ses_s", "local", options);

    expect(readMetadata(join(localDir, "ses_s", "metadata.json"))).toEqual({
      sessionId: "ses_s",
      subSessions: ["child_a", "child_b"],
    });
  });

  it("preserves the global session control when the source is global storage", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", {
      sessionId: "ses_s",
      trace_enabled: false,
      storage_preference: "local",
    });
    metadata(localDir, "ses_s", { sessionId: "ses_s", trace_enabled: true });
    const plan = planMigration("ses_s", "local", options);
    expect(plan.metadata).toEqual({
      carried: ["storage_preference"],
      conflicts: [{ field: "trace_enabled", source: false, target: true, kept: "source" }],
    });

    await migrateSession("ses_s", "local", options);

    expect(readMetadata(join(localDir, "ses_s", "metadata.json"))).toEqual({
      sessionId: "ses_s",
      trace_enabled: false,
      storage_preference: "local",
    });
  });

  it("keeps the global session control when the source is project storage", async () => {
    record(localDir, "ses_s", 1);
    record(globalDir, "ses_s", 2);
    metadata(localDir, "ses_s", { sessionId: "ses_s", trace_enabled: true });
    metadata(globalDir, "ses_s", { sessionId: "ses_s", trace_enabled: false });
    const plan = planMigration("ses_s", "global", options);
    expect(plan.metadata).toEqual({
      carried: [],
      conflicts: [{ field: "trace_enabled", source: true, target: false, kept: "target" }],
    });

    await migrateSession("ses_s", "global", options);

    expect(readMetadata(join(globalDir, "ses_s", "metadata.json"))).toEqual({
      sessionId: "ses_s",
      trace_enabled: false,
    });
    expect(existsSync(join(localDir, "ses_s"))).toBe(false);
  });

  it("keeps the target directory marker and removes the source marker", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(globalDir, "ses_s", GENERATION), "source-marker");
    writeFileSync(join(localDir, "ses_s", GENERATION), "target-marker");

    await migrateSession("ses_s", "local", options);

    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual([GENERATION, "1.json", "2.json"]);
    expect(readFileSync(join(localDir, "ses_s", GENERATION), "utf8")).toBe("target-marker");
    expect(existsSync(join(globalDir, "ses_s"))).toBe(false);
  });

  it("leaves both storages untouched when the first move fails", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { title: "Source title", trace_enabled: true });
    const target = metadata(localDir, "ses_s", { sessionId: "ses_s" });
    failRename("1.json");

    await expect(migrateSession("ses_s", "local", options)).rejects.toMatchObject({
      statusCode: 409,
      message:
        "Moving ses_s failed (global and project storage are on different file systems (EXDEV)). No files were changed.",
    });

    expect(readdirSync(join(globalDir, "ses_s")).sort()).toEqual(["1.json", "metadata.json"]);
    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual(["2.json", "metadata.json"]);
    expect(readFileSync(target, "utf8")).toBe(JSON.stringify({ sessionId: "ses_s" }));
    expect(
      files(globalDir)
        .concat(files(localDir))
        .filter((f) => f.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("moves every record back when a later move fails", async () => {
    record(globalDir, "ses_s", 1);
    record(globalDir, "ses_s", 3);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { title: "Source title" });
    failRename("3.json");

    await expect(migrateSession("ses_s", "local", options)).rejects.toMatchObject({
      statusCode: 409,
      message:
        "Moving ses_s failed (global and project storage are on different file systems (EXDEV)). No files were changed.",
    });

    expect(readdirSync(join(globalDir, "ses_s")).sort()).toEqual([
      "1.json",
      "3.json",
      "metadata.json",
    ]);
    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual(["2.json"]);
    expect(
      files(globalDir)
        .concat(files(localDir))
        .filter((f) => f.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("moves every record back when the merged metadata cannot be written", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { title: "Source title", trace_enabled: true });
    const target = metadata(localDir, "ses_s", { sessionId: "ses_s", title: "Target title" });
    vi.mocked(safeRenameSync).mockImplementation((src, dest) => {
      if (src.endsWith(".tmp") && src.includes("metadata.json"))
        throw Object.assign(new Error("Access is denied"), { code: "EPERM" });
      platform.rename!(src, dest);
    });

    await expect(migrateSession("ses_s", "local", options)).rejects.toMatchObject({
      statusCode: 409,
      message: "Moving ses_s failed (EPERM). No files were changed.",
    });

    expect(readdirSync(join(globalDir, "ses_s")).sort()).toEqual(["1.json", "metadata.json"]);
    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual(["2.json", "metadata.json"]);
    expect(readFileSync(target, "utf8")).toBe(
      JSON.stringify({ sessionId: "ses_s", title: "Target title" }),
    );
    expect(
      files(globalDir)
        .concat(files(localDir))
        .filter((f) => f.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("refuses storages on different file systems before changing anything", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { title: "Source title" });
    const target = metadata(localDir, "ses_s", { sessionId: "ses_s" });
    vi.mocked(statSync).mockImplementation((path, opts) => {
      const stats = real.statSync(path, opts);
      if (!opts?.bigint) return stats;
      const probed = stats as BigIntStats;
      return { ...probed, dev: BigInt(path === join(localDir, "ses_s") ? 2 : 1) };
    });

    await expect(migrateSession("ses_s", "local", options)).rejects.toMatchObject({
      statusCode: 409,
      message:
        "Cannot move ses_s: global and project storage are on different file systems. Move both storages onto the same volume, or copy the session directory manually.",
    });

    expect(readdirSync(join(globalDir, "ses_s")).sort()).toEqual(["1.json", "metadata.json"]);
    expect(readdirSync(join(localDir, "ses_s")).sort()).toEqual(["2.json", "metadata.json"]);
    expect(readFileSync(target, "utf8")).toBe(JSON.stringify({ sessionId: "ses_s" }));
    expect(
      files(globalDir)
        .concat(files(localDir))
        .filter((f) => f.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("keeps the session controls in global storage when the records move to project storage", async () => {
    // The plugin reads trace_enabled and storage_preference from global
    // metadata even for a session that records into project storage.
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", {
      title: "Source title",
      trace_enabled: true,
      storage_preference: "local",
      folderPath: "/project",
    });
    metadata(localDir, "ses_s", { sessionId: "ses_s" });

    await migrateSession("ses_s", "local", options);

    const globalDirAfter = join(globalDir, "ses_s");
    expect(readdirSync(globalDirAfter).sort()).toEqual(["metadata.json"]);
    // Only the controls stay behind; descriptive fields live in the target.
    expect(readMetadata(join(globalDirAfter, "metadata.json"))).toEqual({
      trace_enabled: true,
      storage_preference: "local",
    });
    const merged = readMetadata(join(localDir, "ses_s", "metadata.json"));
    expect(merged).toMatchObject({
      sessionId: "ses_s",
      title: "Source title",
      trace_enabled: true,
      storage_preference: "local",
    });
    expect(existsSync(join(localDir, "ses_s", "1.json"))).toBe(true);
  });

  it("leaves no global metadata behind when the session has no controls", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    metadata(globalDir, "ses_s", { title: "Source title" });
    metadata(localDir, "ses_s", { sessionId: "ses_s" });

    await migrateSession("ses_s", "local", options);

    expect(existsSync(join(globalDir, "ses_s"))).toBe(false);
  });

  it("refuses to move records while a reservation is pending", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    writeFileSync(join(localDir, "ses_s", "3.pending"), "{}");
    await expect(migrateSession("ses_s", "local", options)).rejects.toThrow(
      "unfinished record reservation",
    );
    expect(existsSync(join(globalDir, "ses_s", "1.json"))).toBe(true);
  });

  it("refuses to move records while fallback backups exist", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    mkdirSync(join(localDir, "fallback"));
    writeFileSync(join(localDir, "fallback", "ses_s-2-1.json"), "{}");
    await expect(migrateSession("ses_s", "local", options)).rejects.toThrow(
      "unrecovered fallback records",
    );
    expect(existsSync(join(globalDir, "ses_s", "1.json"))).toBe(true);
  });

  it("leaves the merged session visible to the session list", async () => {
    record(globalDir, "ses_s", 1);
    record(localDir, "ses_s", 2);
    await migrateSession("ses_s", "global", options);
    const sessions = await listSessionsFromBothDirsAsync(options);
    expect(sessions.map((s) => s.id)).toEqual(["ses_s"]);
    expect(sessions[0].requestCount).toBe(2);
  });
});
