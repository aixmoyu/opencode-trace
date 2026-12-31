/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, homedir: () => process.env._TEST_DIR_ || original.homedir() };
});

vi.hoisted(() => {
  process.env._TEST_DIR_ = "/tmp/opencode-trace-migrate-test";
});

vi.mock("@opencode-trace/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@opencode-trace/core")>();
  return {
    ...original,
    store: {
      ...original.store,
      planMigration: vi.fn(),
      migrateSession: vi.fn(),
    },
  };
});

import { store } from "@opencode-trace/core";
import { cmdMigrate } from "./migrate.js";
import * as utils from "../utils.js";

const GLOBAL_TRACE_DIR = utils.GLOBAL_TRACE_DIR;
const LOCAL_TRACE_DIR = utils.LOCAL_TRACE_DIR;

function mockExit() {
  return vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("exit");
  }) as never);
}

function plan(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "ses_a",
    source: GLOBAL_TRACE_DIR,
    target: LOCAL_TRACE_DIR,
    targetName: "local" as const,
    moves: [{ name: "1.json", size: 4096 }],
    keptTarget: ["metadata.json"],
    bytes: 4096,
    metadata: { carried: [], conflicts: [] },
    ...overrides,
  };
}

describe("cmdMigrate", () => {
  let log: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    log = vi.spyOn(console, "log").mockImplementation(() => {});
    err = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires a session ID and a target", async () => {
    const exit = mockExit();
    await expect(cmdMigrate([])).rejects.toThrow("exit");
    expect(err).toHaveBeenLastCalledWith(
      "Error: Specify a session ID. Usage: migrate <session-id> --to global|local [--dry-run] [--yes]",
    );
    await expect(cmdMigrate(["ses_a"])).rejects.toThrow("exit");
    expect(err).toHaveBeenLastCalledWith(
      "Error: Specify the destination with --to global or --to local.",
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("prints the plan and moves nothing on --dry-run", async () => {
    vi.mocked(store.planMigration).mockReturnValue(plan());
    await cmdMigrate(["ses_a", "--to", "local", "--dry-run"]);
    expect(store.migrateSession).not.toHaveBeenCalled();
    expect(log.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      "ses_a: 1 file from global storage -> local",
      "  1.json  (4.0 KB)",
      "Dry run: nothing was moved.",
    ]);
  });

  it("refuses a value on a bare option before planning or moving", async () => {
    // Review round 3: `migrate s --to local --dry-run=true` used to move the
    // records, because the lenient parser dropped the unknown spelling.
    for (const arg of ["--dry-run=true", "--dry-run=", "--yes=false", "--force"]) {
      vi.clearAllMocks();
      await expect(cmdMigrate(["ses_a", "--to", "local", arg, "--yes"])).rejects.toThrow("exit");
      expect(err).toHaveBeenLastCalledWith(
        expect.stringMatching(/^Error: (Option --|Unknown option)/),
      );
    }
    expect(store.planMigration).not.toHaveBeenCalled();
    expect(store.migrateSession).not.toHaveBeenCalled();
  });

  it("prints the metadata merge decisions in the plan", async () => {
    vi.mocked(store.planMigration).mockReturnValue(
      plan({
        metadata: {
          carried: ["parentID", "trace_enabled"],
          conflicts: [
            { field: "title", source: "Global title", target: "Local title", kept: "target" },
            { field: "trace_enabled", source: false, target: true, kept: "source" },
          ],
        },
      }),
    );
    await cmdMigrate(["ses_a", "--to", "local", "--dry-run"]);
    expect(log.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      "ses_a: 1 file from global storage -> local",
      "  1.json  (4.0 KB)",
      "Metadata: carrying parentID, trace_enabled from global storage into the merged session.",
      'Metadata conflict: title is "Global title" in global storage and "Local title" in local storage; keeping the local value.',
      "Metadata conflict: trace_enabled is false in global storage and true in local storage; keeping the global value.",
      "Dry run: nothing was moved.",
    ]);
    expect(store.migrateSession).not.toHaveBeenCalled();
  });

  it("refuses to move records without --yes when stdin is not a terminal", async () => {
    vi.mocked(store.planMigration).mockReturnValue(plan({ moves: [], bytes: 0 }));
    mockExit();
    await expect(cmdMigrate(["ses_a", "--to", "local"])).rejects.toThrow("exit");
    expect(err).toHaveBeenLastCalledWith(
      "Refusing to move records without --yes when stdin is not a terminal.",
    );
  });

  it("moves the records with --yes", async () => {
    vi.mocked(store.planMigration).mockReturnValue(plan());
    vi.mocked(store.migrateSession).mockResolvedValue({
      sessionId: "ses_a",
      targetName: "local",
      moved: ["1.json"],
      keptTarget: [],
      bytes: 4096,
    });
    await cmdMigrate(["ses_a", "--to", "local", "--yes"]);
    expect(store.migrateSession).toHaveBeenCalledWith("ses_a", "local", {
      globalDir: GLOBAL_TRACE_DIR,
      localDir: LOCAL_TRACE_DIR,
    });
    expect(log.mock.calls.map((c: unknown[]) => String(c[0]))).toContain(
      "Merged 1 file into local storage (4.0 KB).",
    );
  });

  it("reports plan errors and exits", async () => {
    vi.mocked(store.planMigration).mockImplementation(() => {
      throw new Error("Session not found: ses_x");
    });
    mockExit();
    await expect(cmdMigrate(["ses_x", "--to", "global", "--yes"])).rejects.toThrow("exit");
    expect(err).toHaveBeenLastCalledWith("Error: Session not found: ses_x");
  });
});
