/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";

// Passthrough spy: the real locks are still taken, the call records the roots.
vi.mock("./lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lock.js")>();
  return { ...actual, withStorageLocks: vi.fn(actual.withStorageLocks) };
});

import { withStorageLocks } from "./lock.js";
import { importSessionZip } from "./export.js";

let globalDir: string;
let localDir: string;

beforeEach(() => {
  globalDir = mkdtempSync(join(tmpdir(), "ot-export-g-"));
  localDir = mkdtempSync(join(tmpdir(), "ot-export-l-"));
});

afterEach(() => {
  vi.mocked(withStorageLocks).mockClear();
  rmSync(globalDir, { recursive: true, force: true });
  rmSync(localDir, { recursive: true, force: true });
});

const CREATED = "2026-01-01T00:00:00.000Z";

function record(purpose: string) {
  return {
    id: 1,
    purpose,
    requestAt: CREATED,
    responseAt: CREATED,
    request: { method: "POST", url: "http://x", headers: {}, body: null },
    response: { status: 200, statusText: "OK", headers: {}, body: null },
    error: null,
  };
}

function seed(root: string, id: string, title: string) {
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(
    join(root, id, "metadata.json"),
    JSON.stringify({ sessionId: id, title, createdAt: CREATED }),
  );
  writeFileSync(join(root, id, "1.json"), JSON.stringify(record(title)));
}

function archive(id: string): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    `sessions/${id}/metadata.json`,
    Buffer.from(JSON.stringify({ sessionId: id, title: "Archive", createdAt: CREATED })),
  );
  zip.addFile(`sessions/${id}/1.json`, Buffer.from(JSON.stringify(record("archive"))));
  zip.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({ exportedAt: CREATED, mainSession: id, sessions: [id], version: "1.0" }),
    ),
  );
  return zip.toBuffer();
}

const title = (root: string, id: string) =>
  JSON.parse(readFileSync(join(root, id, "metadata.json"), "utf8")).title;

// Every file under a storage root with its bytes, including dot files, and
// every directory (as "<dir>"), so a test can prove that nothing at all was
// written, removed or created. An empty directory is visible only as its own
// entry, which is what catches a preview that tidies it away.
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    out[prefix] = "<dir>";
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix + name;
      if (statSync(path).isDirectory()) walk(path, rel + "/");
      else out[rel] = readFileSync(path, "utf8");
    }
  };
  walk(root, "");
  return out;
}

// Import into either storage with the other one as the second root.
// Import into either storage with the other one as the second root.
const directions = [
  { name: "project", dest: () => localDir, other: () => globalDir },
  { name: "global", dest: () => globalDir, other: () => localDir },
];

describe.each(directions)("importSessionZip into $name storage", (direction) => {
  const dest = direction.dest;
  const other = direction.other;

  beforeEach(() => {
    seed(other(), "same", "Existing");
  });

  it("reports a session in the other storage as a conflict and writes nothing", async () => {
    const result = await importSessionZip(archive("same"), { traceDir: dest(), otherDir: other() });
    expect(result).toEqual({
      status: "conflict",
      conflicts: [
        {
          sessionId: "same",
          existing: { requestCount: 1, createdAt: CREATED },
          importing: { requestCount: 1, createdAt: CREATED },
        },
      ],
    });
    expect(readdirSync(dest()).filter((name) => name === "same")).toEqual([]);
    expect(title(other(), "same")).toBe("Existing");
  });

  it("renames the imported session and leaves the other storage untouched", async () => {
    const result = await importSessionZip(archive("same"), {
      traceDir: dest(),
      otherDir: other(),
      conflictStrategy: "rename",
    });
    expect(result.status).toBe("success");
    expect(result.importedSessions).toEqual([
      { sessionId: "same", requestCount: 1, strategy: "rename", newId: "same-imported" },
    ]);
    expect(existsSync(join(dest(), "same-imported", "1.json"))).toBe(true);
    expect(existsSync(join(dest(), "same"))).toBe(false);
    expect(title(other(), "same")).toBe("Existing");
    expect(readdirSync(join(other(), "same")).sort()).toEqual(["1.json", "metadata.json"]);
  });

  it("skips a conflicting session without creating it in the destination", async () => {
    const result = await importSessionZip(archive("same"), {
      traceDir: dest(),
      otherDir: other(),
      conflictStrategy: "skip",
    });
    expect(result).toEqual({ status: "success", importedSessions: [] });
    expect(existsSync(join(dest(), "same"))).toBe(false);
    expect(title(other(), "same")).toBe("Existing");
  });

  it("refuses to overwrite a session that lives in the other storage", async () => {
    await expect(
      importSessionZip(archive("same"), {
        traceDir: dest(),
        otherDir: other(),
        conflictStrategy: "overwrite",
      }),
    ).rejects.toThrow("Cannot overwrite session same stored in " + other());
    expect(title(other(), "same")).toBe("Existing");
    expect(existsSync(join(dest(), "same"))).toBe(false);
  });

  it("refuses to overwrite a session that lives in both storages", async () => {
    seed(dest(), "same", "Old");
    await expect(
      importSessionZip(archive("same"), {
        traceDir: dest(),
        otherDir: other(),
        conflictStrategy: "overwrite",
      }),
    ).rejects.toThrow("Cannot overwrite session same stored in " + other());
    // The destination copy is left as it was.
    expect(title(dest(), "same")).toBe("Old");
    expect(title(other(), "same")).toBe("Existing");
  });

  it("locks both storage roots", async () => {
    const importDir = dest();
    const otherRoot = other();
    await importSessionZip(archive("fresh"), { traceDir: importDir, otherDir: otherRoot });
    expect(withStorageLocks).toHaveBeenCalledWith([importDir, otherRoot], expect.any(Function));
    expect(existsSync(join(importDir, ".trace-lock"))).toBe(false);
    expect(existsSync(join(otherRoot, ".trace-lock"))).toBe(false);
  });

  it("still accepts localDir as the other root", async () => {
    const result = await importSessionZip(archive("same"), { traceDir: dest(), localDir: other() });
    expect(result.status).toBe("conflict");
  });

  it("imports without touching a session that only the destination holds when no other root is given", async () => {
    rmSync(join(other(), "same"), { recursive: true });
    seed(dest(), "same", "Old");
    const result = await importSessionZip(archive("fresh"), { traceDir: dest() });
    expect(result.status).toBe("success");
    expect(title(dest(), "same")).toBe("Old");
    expect(withStorageLocks).toHaveBeenCalledWith([dest()], expect.any(Function));
  });

  it("dry run reports the plan and writes nothing to either storage", async () => {
    const before = { dest: snapshot(dest()), other: snapshot(other()) };
    const result = await importSessionZip(archive("fresh"), {
      traceDir: dest(),
      otherDir: other(),
      dryRun: true,
    });
    expect(result).toEqual({
      status: "success",
      dryRun: true,
      importedSessions: [
        { sessionId: "fresh", requestCount: 1, strategy: "none", newId: undefined },
      ],
    });
    expect(snapshot(dest())).toEqual(before.dest);
    expect(snapshot(other())).toEqual(before.other);
    // No temporary directory is left behind either.
    expect(readdirSync(dest()).some((name) => name.startsWith(".temp-import-"))).toBe(false);
  });

  it("dry run reports the same rename target as the real import", async () => {
    const plan = await importSessionZip(archive("same"), {
      traceDir: dest(),
      otherDir: other(),
      conflictStrategy: "rename",
      dryRun: true,
    });
    expect(plan.importedSessions?.[0]).toMatchObject({
      strategy: "rename",
      newId: "same-imported",
    });
    expect(existsSync(join(dest(), "same-imported"))).toBe(false);

    const real = await importSessionZip(archive("same"), {
      traceDir: dest(),
      otherDir: other(),
      conflictStrategy: "rename",
    });
    expect(real.importedSessions?.[0]).toEqual(plan.importedSessions?.[0]);
    expect(existsSync(join(dest(), "same-imported"))).toBe(true);
  });

  it("dry run still reports a conflict under the prompt strategy", async () => {
    const before = { dest: snapshot(dest()), other: snapshot(other()) };
    const result = await importSessionZip(archive("same"), {
      traceDir: dest(),
      otherDir: other(),
      dryRun: true,
    });
    expect(result.status).toBe("conflict");
    expect(snapshot(dest())).toEqual(before.dest);
    expect(snapshot(other())).toEqual(before.other);
  });

  it("dry run leaves an empty directory in the destination alone", async () => {
    // A previous import that failed may leave an empty directory behind. The
    // preview used to remove it, which is a change to the destination.
    mkdirSync(join(dest(), "fresh"));
    const before = { dest: snapshot(dest()), other: snapshot(other()) };
    await importSessionZip(archive("fresh"), {
      traceDir: dest(),
      otherDir: other(),
      dryRun: true,
    });
    expect(snapshot(dest())).toEqual(before.dest);
    expect(snapshot(other())).toEqual(before.other);
    expect(existsSync(join(dest(), "fresh"))).toBe(true);
    expect(readdirSync(join(dest(), "fresh"))).toEqual([]);

    // The real import still replaces the empty directory with the session.
    const real = await importSessionZip(archive("fresh"), {
      traceDir: dest(),
      otherDir: other(),
    });
    expect(real.status).toBe("success");
    expect(title(dest(), "fresh")).toBe("Archive");
  });

  it("dry run does not create a destination storage that does not exist yet", async () => {
    const missing = join(tmpdir(), "trace-missing-" + process.pid + "-" + Date.now());
    expect(existsSync(missing)).toBe(false);
    // The preview's own scratch directory is in the system temporary folder,
    // not in the destination, and is removed afterwards.
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("opencode-trace-import-"));
    await importSessionZip(archive("fresh"), { traceDir: missing, dryRun: true });
    // The preview has nowhere to report into, and must not bring it into being.
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("opencode-trace-import-"))).toEqual(
      before,
    );
  });

  it("a batch preview counts the names earlier archives of the batch would claim", async () => {
    // Two archives holding the same session: the real imports rename the second
    // one, because the first has claimed the name by then.
    const reservedIds = new Set<string>();
    const first = await importSessionZip(archive("fresh"), {
      traceDir: dest(),
      otherDir: other(),
      conflictStrategy: "rename",
      dryRun: true,
      reservedIds,
    });
    const second = await importSessionZip(archive("fresh"), {
      traceDir: dest(),
      otherDir: other(),
      conflictStrategy: "rename",
      dryRun: true,
      reservedIds,
    });
    expect(first.importedSessions?.[0]).toMatchObject({ strategy: "none", newId: undefined });
    expect(second.importedSessions?.[0]).toMatchObject({
      strategy: "rename",
      newId: "fresh-imported",
    });
  });

  // The reviewer's case: two archives of the same session, a preview, and a
  // destination that already holds that session. The second archive meets a
  // cross-storage conflict, so the batch fails part-way. Nothing that existed
  // before the batch, and nothing the first archive would have imported, may
  // be removed by the failure of the second.
  it("a failed preview of a batch leaves every session of the destination in place", async () => {
    seed(dest(), "s", "Original");
    const before = { dest: snapshot(dest()), other: snapshot(other()) };
    const reservedIds = new Set<string>();
    const preview = (id: string, extra: Record<string, unknown> = {}) =>
      importSessionZip(archive(id), {
        traceDir: dest(),
        otherDir: other(),
        conflictStrategy: "overwrite",
        dryRun: true,
        reservedIds,
        ...extra,
      });
    const first = await preview("s");
    expect(first.importedSessions?.[0]).toMatchObject({ strategy: "overwrite" });
    // The second archive holds a session that lives in the other storage.
    await expect(preview("same")).rejects.toThrow();
    expect(snapshot(dest())).toEqual(before.dest);
    expect(snapshot(other())).toEqual(before.other);
  });

  // The outcome of an archive in a batch depends on the archives before it,
  // so the preview of a batch must make the same decisions the batch makes.
  // Two archives of one session, against an empty destination and against one
  // that already holds it, under every strategy.
  describe.each([false, true])("batch of two archives, destination %s", (seeded) => {
    const strategies = ["prompt", "rename", "skip", "overwrite"] as const;
    const outcomes = async (strategy: (typeof strategies)[number], dryRun: boolean) => {
      const reservedIds = new Set<string>();
      const results: string[] = [];
      // Two archives of the same session, imported one after the other.
      for (const _ of ["a", "b"]) {
        try {
          const result = await importSessionZip(archive("s"), {
            traceDir: dest(),
            otherDir: other(),
            conflictStrategy: strategy,
            dryRun,
            reservedIds,
          });
          results.push(
            result.status +
              "[" +
              (result.importedSessions ?? [])
                .map((s) => s.strategy + (s.newId ? "->" + s.newId : ""))
                .join(",") +
              "]",
          );
        } catch (error) {
          results.push("ERROR " + (error as Error).message);
        }
      }
      return results;
    };
    it.each(strategies)("%s: the preview decides as the import does", async (strategy) => {
      if (seeded) seed(dest(), "s", "Original");
      const preview = await outcomes(strategy, true);
      const real = await outcomes(strategy, false);
      expect(preview).toEqual(real);
    });
  });
});
